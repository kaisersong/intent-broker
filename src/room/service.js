import { createSharedRoomService } from './shared-service.js';
/**
 * CollaborationRoom service (design §6, §7, §8, §10).
 *
 * Every mutation receives a TrustedActorContext and default denies. This
 * service is the single materialization gate for Room state — the generic
 * intent surface, relay, session bridges and adapters never write here.
 *
 * Permission matrix (design §10.1):
 *   create Room:          user yes | agent no | system via createRoomAllowlist scopes
 *   archive Room:         owner user yes | agent no | system no (default)
 *   add/remove member:    owner user yes | agent no | system no (default)
 *   send text message:    active user/agent member yes | system no
 *   send project_event:   system kswarm publisher scope only
 *   start team_once:      user yes | agent no | system no
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  ROOM_MAX_ACTIVE_AGENT_MEMBERS,
  ROOM_WAKE_CLAIM_GRACE_MS,
  ROOM_MEMBERSHIP_LEASE_TTL_MS,
} from './constants.js';
import { verifyTrustedActorContext } from './trusted-context.js';
import { createRoomWorkspaceService } from './workspace-service.js';

function fail(code, extra = {}) {
  return { ok: false, code, ...extra };
}

function recipientKeyForActor(actor) {
  if (actor.kind === 'user') return `user:${actor.userId}`;
  if (actor.kind === 'agent') return `agent:${actor.logicalAgentId}`;
  return null;
}

function nowDate(now) {
  return now instanceof Date ? now : new Date(now ?? Date.now());
}

function isoNow(now) {
  return nowDate(now).toISOString();
}

function hasScope(ctx, scope) {
  return Array.isArray(ctx?.scopes) && ctx.scopes.includes(scope);
}

export function createRoomService({
  store,
  systemCreateRoomAllowlist = [],
  listProjectBlockers = async () => ({ blockers: [] }),
  wakeClaimGraceMs = ROOM_WAKE_CLAIM_GRACE_MS,
  now = () => new Date(),
} = {}) {
  const workspace = createRoomWorkspaceService({ store, now });
  const shared = createSharedRoomService({ store, now });
  function requireVerifiedCtx(ctx) {
    const verification = verifyTrustedActorContext(ctx);
    if (!verification.ok) return verification;
    return null;
  }

  function getRoom(roomId) {
    const room = store.getRoomRow(roomId);
    if (!room || room.deletedAt || room.sharedWorkspaceId) return null;
    return room;
  }

  function requireRoom(roomId) {
    return getRoom(roomId) ?? fail('room_not_found');
  }

  function activeMembers(roomId) {
    return store.listMembers(roomId).filter((m) => m.status === 'active');
  }

  function requireActiveMember(roomId, ctx) {
    const member = store.getMember(roomId, ctx.actor);
    if (!member || member.status !== 'active') {
      return fail('room_membership_required');
    }
    return null;
  }

  function requireActiveOwner(roomId, ctx) {
    const member = store.getMember(roomId, ctx.actor);
    if (!member || member.status !== 'active') {
      return fail('room_membership_required');
    }
    if (member.role !== 'owner') {
      return fail('room_actor_forbidden');
    }
    return null;
  }

  function requireActiveRoom(room) {
    if (room.status !== 'active') {
      return fail('room_archived', { status: room.status });
    }
    return null;
  }

  function snapshotWithMembers(room) {
    return { room: { ...room, requiredProtocol: workspace.requiresProtocol(room.roomId) ? 'room_workspace_v1' : null }, members: store.listMembers(room.roomId) };
  }

  function contextCurrentUser() {
    return { sessionId: 'sess-user-1', requestSource: 'user', actor: { kind: 'user', userId: 'user.local' }, allowedLogicalAgentIds: [], issuedAt: isoNow(now()) };
  }
  void contextCurrentUser;

  // ---------------------------------------------------------------- create
  function createRoom(input = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    if (ctx.requestSource === 'agent') {
      return fail('room_actor_forbidden');
    }
    if (ctx.requestSource === 'system') {
      const allowed = systemCreateRoomAllowlist.some((scope) => hasScope(ctx, scope));
      if (!allowed) return fail('room_actor_forbidden');
    }

    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) return fail('room_input_invalid', { field: 'title' });

    const memberAgentIds = Array.isArray(input.memberAgentIds) ? input.memberAgentIds : null;
    if (!memberAgentIds) return fail('room_input_invalid', { field: 'memberAgentIds' });

    const uniqueAgents = new Set(memberAgentIds);
    if (uniqueAgents.size !== memberAgentIds.length) {
      return fail('room_member_duplicate');
    }
    if (uniqueAgents.size > ROOM_MAX_ACTIVE_AGENT_MEMBERS) {
      return fail('room_member_limit_exceeded', { limit: ROOM_MAX_ACTIVE_AGENT_MEMBERS });
    }

    const key = typeof input.clientRequestKey === 'string' ? input.clientRequestKey.trim() : '';
    if (input.clientRequestKey !== undefined && (!key || key.length > 256)) return fail('room_input_invalid', {field:'clientRequestKey'});
    const intro = input.botIntroduction;
    if (intro !== undefined) {
      if (ctx.requestSource !== 'user' || !key || memberAgentIds.length !== 1) return fail('room_actor_forbidden');
      const shortText = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
      if (!intro || typeof intro !== 'object' || Object.keys(intro).some(k => !['text', 'suggestions'].includes(k))
        || !shortText(intro.text, 1200) || !Array.isArray(intro.suggestions) || intro.suggestions.length > 4
        || !intro.suggestions.every(s => shortText(s, 120))) return fail('room_input_invalid', { field: 'botIntroduction' });
    }
    // Stable, actor-scoped identity makes retries survive a lost response and
    // restart without granting access to another owner's creation operation.
    const keyedRoomId = key ? 'room-' + createHash('sha256').update(JSON.stringify([ctx.requestSource,ctx.actor.kind==='user'?ctx.actor.userId:ctx.actor.service,key])).digest('hex').slice(0,32) : null;
    if (keyedRoomId) {
      const prior = store.getRoomRow(keyedRoomId);
      if (prior?.sharedWorkspaceId) return fail('room_not_found');
      if (prior) {
        const priorAgents = activeMembers(prior.roomId).filter(member=>member.subject.kind==='agent').map(member=>member.subject.logicalAgentId).sort();
        const sameMembers = JSON.stringify(priorAgents) === JSON.stringify([...uniqueAgents].sort());
        if (prior.status!=='active' || prior.title!==title || (prior.description??'')!==(input.description??'') || !sameMembers) return fail('room_create_request_conflict');
        if (intro) {
          const first = store.getMessageByIdempotency(prior.roomId, 'bot-introduction');
          if (first?.sourceRef?.kind !== 'bot_introduction' || first.text !== intro.text
            || JSON.stringify(first.sourceRef.suggestions) !== JSON.stringify(intro.suggestions)) return fail('room_create_request_conflict');
        }
        return {ok:true,reused:true,...snapshotWithMembers(prior)};
      }
    }

    const origin = ctx.requestSource === 'system'
      ? (input.origin ?? 'system_recovery')
      : 'user_created';
    const timestamp = isoNow(now());
    const room = {
      roomId: keyedRoomId ?? `room-${randomUUID()}`,
      title,
      description: input.description,
      status: 'active',
      origin,
      createdBy: ctx.actor,
      revision: 1,
      discussionEpoch: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const members = [
      ...(ctx.requestSource === 'user'
        ? [{
            roomId: room.roomId,
            subject: ctx.actor,
            role: 'owner',
            status: 'active',
            addedBy: ctx.actor,
            membershipRevision: 1,
            addedAt: timestamp,
          }]
        : []),
      ...[...uniqueAgents].map((logicalAgentId) => ({
        roomId: room.roomId,
        subject: { kind: 'agent', logicalAgentId },
        role: 'member',
        status: 'active',
        addedBy: ctx.actor,
        membershipRevision: 1,
        addedAt: timestamp,
      })),
    ];

    if (ctx.requestSource === 'system') {
      for (const userId of input.ownerUserIds ?? []) {
        members.push({
          roomId: room.roomId,
          subject: { kind: 'user', userId },
          role: 'owner',
          status: 'active',
          addedBy: ctx.actor,
          membershipRevision: 1,
          addedAt: timestamp,
        });
      }
    }

    store.withTransaction(() => {
      store.insertRoom(room);
      for (const member of members) store.insertMember(member);
      if (intro) {
        const sender = { kind: 'agent', logicalAgentId: memberAgentIds[0] };
        const message = {
          messageId: `rm-${randomUUID()}`, roomId: room.roomId, threadId: `thread-${room.roomId}`, sender,
          kind: 'text', text: intro.text, contextScope: { kind: 'room_only' }, mentions: [], responsePolicy: 'none',
          sourceRef: { kind: 'bot_introduction', suggestions: intro.suggestions }, idempotencyKey: 'bot-introduction',
          roomSequence: store.nextRoomSequence(room.roomId), discussionEpoch: room.discussionEpoch, createdAt: timestamp,
        };
        store.insertMessage(message);
        for (const delivery of buildDeliveries(room, message, sender, ctx.hostParticipantId)) store.insertDelivery(delivery);
      }
    });

    return { ok: true, ...snapshotWithMembers(room) };
  }

  // ---------------------------------------------------------------- archive
  function updateRoomMetadata({roomId,title,description,expectedRoomRevision}={},ctx=null){
    const invalid=requireVerifiedCtx(ctx);if(invalid)return invalid;
    const room=requireRoom(roomId);if(room.ok===false)return room;
    const ownerError=requireActiveOwner(roomId,ctx);if(ownerError)return ownerError;
    if(ctx.requestSource!=='user')return fail('room_actor_forbidden');
    const inactive=requireActiveRoom(room);if(inactive)return inactive;
    if(typeof title!=='string'||!title.trim()||title.length>120||typeof description!=='string'||description.length>8192||!Number.isSafeInteger(expectedRoomRevision))return fail('room_input_invalid');
    if(room.title===title.trim()&&(room.description??'')===description)return {ok:true,reused:true,...snapshotWithMembers(room)};
    if(room.revision!==expectedRoomRevision)return fail('room_revision_conflict');
    store.withTransaction(()=>{const current=store.getRoomRow(roomId);if(current.revision!==expectedRoomRevision||current.status!=='active')throw Error('room_revision_conflict');store.updateRoom(roomId,{title:title.trim(),description,revision:room.revision+1,updatedAt:isoNow(now())});});
    return {ok:true,...snapshotWithMembers(store.getRoomRow(roomId))};
  }

  function archiveRoom({ roomId, expectedRoomRevision } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const ownerError = requireActiveOwner(roomId, ctx);
    if (ownerError) return ownerError;
    if (ctx.requestSource !== 'user') return fail('room_actor_forbidden');

    if (room.status !== 'active') {
      // archiving/archived rooms stay in their terminal settlement state
      return { ok: true, room: store.getRoomRow(roomId), members: store.listMembers(roomId) };
    }

    if (typeof expectedRoomRevision === 'number' && expectedRoomRevision !== room.revision) {
      return fail('room_revision_conflict', { expectedRoomRevision, actualRoomRevision: room.revision });
    }

    const disclosure = workspace.prepareArchiveDisclosure({roomId,expectedRoomRevision:room.revision},ctx);
    if (!disclosure.ok) return disclosure;
    if (disclosure.blocked) return fail('disclosure_revocation_pending',{mutationId:disclosure.mutationId});

    store.withTransaction(() => {
      const current = store.getRoomRow(roomId);
      if (current.status !== 'active' || current.revision !== room.revision) throw new Error('room_revision_conflict');
      store.updateRoom(roomId, {
        status: 'archiving',
        discussionEpoch: room.discussionEpoch + 1,
        updatedAt: isoNow(now()),
      });
      workspace.onRoomMutation(roomId, 'archive');
      if (disclosure.mutationId) workspace.completeArchiveDisclosure({roomId,expectedRoomRevision:room.revision,mutationId:disclosure.mutationId},ctx);
      // cancel every not-yet-claimed wake obligation in the same settlement
      const messages = store.listMessages(roomId);
      for (const message of messages) {
        for (const delivery of store.listDeliveries(message.messageId)) {
          if (delivery.wakeStatus === 'pending') {
            store.updateDelivery(message.messageId, delivery.recipientKey, { wakeStatus: 'cancelled' });
          }
        }
      }
    });

    return { ok: true, room: store.getRoomRow(roomId), members: store.listMembers(roomId) };
  }

  function settleArchiveGrace({ roomId, now: nowOverride } = {}) {
    const room = requireRoom(roomId);
    if (room.ok === false) return room;
    if (room.status !== 'archiving') return { ok: true, room };

    const effectiveNow = nowDate(nowOverride ?? now());
    const claimed = store.listClaimedDeliveries(roomId);
    const unsettled = claimed.filter((delivery) => {
      if (!delivery.claimLeaseUntil) return true;
      return new Date(delivery.claimLeaseUntil).getTime() > effectiveNow.getTime();
    });

    if (unsettled.length > 0) {
      return { ok: true, room: store.getRoomRow(roomId) };
    }

    for (const delivery of claimed) {
      store.updateDelivery(delivery.roomMessageId, delivery.recipientKey, { wakeStatus: 'failed' });
      store.insertAudit({
        roomId,
        roomMessageId: delivery.roomMessageId,
        logicalAgentId: delivery.logicalRecipientId ?? delivery.recipientKey.replace(/^agent:/, ''),
        outcome: 'grace_expired',
        detail: { reason: 'archive_grace_window_expired' },
        createdAt: isoNow(effectiveNow),
      });
    }

    store.updateRoom(roomId, { status: 'archived', archivedAt: isoNow(effectiveNow), updatedAt: isoNow(effectiveNow) });
    return { ok: true, room: store.getRoomRow(roomId) };
  }

  // User-owned logical deletion. Archive is the existing execution/disclosure
  // fence; retain transcript/audit/project references without allowing access.
  function deleteRoom({ roomId, expectedRoomRevision } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;
    if (ctx.requestSource !== 'user' || ctx.actor.kind !== 'user') return fail('room_actor_forbidden');
    if (typeof roomId !== 'string' || !roomId.trim() || !Number.isSafeInteger(expectedRoomRevision) || expectedRoomRevision < 1) return fail('room_input_invalid');
    const room = store.getRoomRow(roomId);
    if (!room || room.sharedWorkspaceId) return fail('room_not_found');
    const ownerError = requireActiveOwner(roomId, ctx);
    if (ownerError) return ownerError;
    if (room.deletedAt) {
      if (room.deletedBy?.userId !== ctx.actor.userId) return fail('room_actor_forbidden');
      return [room.revision, room.revision - 1].includes(expectedRoomRevision)
        ? { ok: true, roomId, deletedAt: room.deletedAt }
        : fail('room_revision_conflict');
    }
    if (room.revision !== expectedRoomRevision) return fail('room_revision_conflict');
    if (store.db.prepare("SELECT 1 FROM room_disclosure_leases WHERE (room_id=? OR room_id='') AND state='PREPARED' LIMIT 1").get(roomId)) return fail('room_delete_pending');
    const archived = archiveRoom({roomId, expectedRoomRevision}, ctx);
    if (!archived.ok) return archived;
    const settled = settleArchiveGrace({roomId});
    if (!settled.ok) return settled;
    return store.withTransaction(() => {
      const current = store.getRoomRow(roomId);
      const owner = requireActiveOwner(roomId, ctx);
      if (owner) return owner;
      if (!current || current.deletedAt || current.revision !== expectedRoomRevision) return fail('room_revision_conflict');
      const pendingClaims = store.db.prepare("SELECT 1 FROM room_workspace_records WHERE room_id=? AND kind='claim' AND json_extract(value_json,'$.executionState') IS NOT 'released' LIMIT 1").get(roomId);
      const heldLease = store.db.prepare("SELECT 1 FROM room_disclosure_leases WHERE (room_id=? OR room_id='') AND state='PREPARED' LIMIT 1").get(roomId);
      const pendingMutation = store.db.prepare("SELECT 1 FROM room_disclosure_mutations WHERE (room_id=? OR room_id='') AND state='PENDING' LIMIT 1").get(roomId);
      if (current.status !== 'archived' || store.listClaimedDeliveries(roomId).length || pendingClaims || heldLease || pendingMutation) return fail('room_delete_pending');
      const deletedAt = isoNow(now());
      store.updateRoom(roomId, {deletedAt, deletedBy: ctx.actor, revision: current.revision + 1});
      return {ok: true, roomId, deletedAt};
    });
  }

  // ---------------------------------------------------------------- members
  function updateRoomMembers({ roomId, expectedRoomRevision, addAgentIds = [], removeAgentIds = [], addUserIds = [], removeUserIds = [], roleChanges = [], aliasChanges = [] } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const ownerError = requireActiveOwner(roomId, ctx);
    if (ownerError) return ownerError;
    if (ctx.requestSource !== 'user') return fail('room_actor_forbidden');

    const roomStateError = requireActiveRoom(room);
    if (roomStateError) return roomStateError;

    if (typeof expectedRoomRevision === 'number' && expectedRoomRevision !== room.revision) {
      return fail('room_revision_conflict', { expectedRoomRevision, actualRoomRevision: room.revision });
    }

    // agent members can never hold the owner role
    for (const change of roleChanges) {
      if (change.role === 'owner' && change.logicalAgentId) {
        return fail('room_actor_forbidden');
      }
    }

    // last active user owner protection (removal + demotion + self-removal)
    const activeUserMembers = activeMembers(roomId).filter((m) => m.subject.kind === 'user');
    const removingUsers = new Set(removeUserIds ?? []);
    const demotingUsers = new Set(
      (roleChanges ?? []).filter((c) => c.userId && c.role && c.role !== 'owner').map((c) => c.userId)
    );
    const remainingOwners = activeUserMembers.filter(
      (m) => m.role === 'owner' && !removingUsers.has(m.subject.userId) && !demotingUsers.has(m.subject.userId)
    );
    if (remainingOwners.length === 0 && activeUserMembers.some((m) => m.role === 'owner')) {
      return fail('room_last_owner_removal_forbidden');
    }

    // duplicate member check across the combined addition set
    const combinedAgents = [...(addAgentIds ?? [])];
    const uniqueCombined = new Set(combinedAgents);
    if (uniqueCombined.size !== combinedAgents.length) {
      return fail('room_member_duplicate');
    }
    const activeAgents = activeMembers(roomId).filter((m) => m.subject.kind === 'agent');
    const existingAgentIds = new Set(activeAgents.map((m) => m.subject.logicalAgentId));
    const removingAgents = new Set(removeAgentIds ?? []);
    const projectedAgentCount =
      existingAgentIds.size - [...removingAgents].filter((id) => existingAgentIds.has(id)).length
      + [...uniqueCombined].filter((id) => !existingAgentIds.has(id)).length;
    if (!Array.isArray(aliasChanges) || aliasChanges.length > ROOM_MAX_ACTIVE_AGENT_MEMBERS) return fail('room_alias_invalid');
    const projectedIds = new Set([...existingAgentIds, ...uniqueCombined].filter(id => !removingAgents.has(id)));
    const aliases = new Map(activeAgents.filter(m => projectedIds.has(m.subject.logicalAgentId)).map(m => [m.subject.logicalAgentId, m.alias ?? '']));
    const changed = new Set();
    for (const change of aliasChanges) {
      if (!change || typeof change.logicalAgentId !== 'string' || !projectedIds.has(change.logicalAgentId) || changed.has(change.logicalAgentId) || typeof change.alias !== 'string') return fail('room_alias_invalid');
      const alias = change.alias.trim();
      if (alias.length > 48 || /[@\p{Cc}\p{Cf}]/u.test(alias) || alias.toLowerCase() === 'all' || projectedIds.has(alias)) return fail('room_alias_invalid');
      changed.add(change.logicalAgentId); aliases.set(change.logicalAgentId, alias);
    }
    const names = [...aliases.values()].filter(Boolean).map(alias => alias.toLowerCase());
    if (new Set(names).size !== names.length) return fail('room_alias_duplicate');
    if (projectedAgentCount > ROOM_MAX_ACTIVE_AGENT_MEMBERS) {
      return fail('room_member_limit_exceeded', { limit: ROOM_MAX_ACTIVE_AGENT_MEMBERS });
    }

    const disclosureInput={roomId,expectedRoomRevision:room.revision,kind:'member-change',payload:{addAgentIds,removeAgentIds,addUserIds,removeUserIds,roleChanges,aliasChanges}};
    const disclosure=workspace.prepareRoomDisclosureMutation(disclosureInput,ctx);
    if(!disclosure.ok)return disclosure;
    if(disclosure.blocked)return fail('disclosure_revocation_pending',{mutationId:disclosure.mutationId});
    const timestamp = isoNow(now());
    store.withTransaction(() => {
      if(store.getRoomRow(roomId).revision!==room.revision)throw new Error('room_revision_conflict');
      for (const logicalAgentId of addAgentIds ?? []) {
        const subject = { kind: 'agent', logicalAgentId };
        const existing = store.getMember(roomId, subject);
        if (existing) {
          store.updateMember(roomId, subject, { status: 'active', membershipRevision: existing.membershipRevision + 1 });
        } else {
          store.insertMember({
            roomId,
            subject,
            role: 'member',
            status: 'active',
            addedBy: ctx.actor,
            membershipRevision: 1,
            addedAt: timestamp,
          });
        }
      }
      for (const logicalAgentId of removeAgentIds ?? []) {
        const subject = { kind: 'agent', logicalAgentId };
        const existing = store.getMember(roomId, subject);
        if (existing && existing.status === 'active') {
          store.updateMember(roomId, subject, { status: 'pending_removal', membershipRevision: existing.membershipRevision + 1 });
        }
      }
      for (const userId of addUserIds ?? []) {
        const subject = { kind: 'user', userId };
        const existing = store.getMember(roomId, subject);
        if (existing) {
          store.updateMember(roomId, subject, { status: 'active', membershipRevision: existing.membershipRevision + 1 });
        } else {
          store.insertMember({
            roomId,
            subject,
            role: 'member',
            status: 'active',
            addedBy: ctx.actor,
            membershipRevision: 1,
            addedAt: timestamp,
          });
        }
      }
      for (const change of roleChanges ?? []) {
        if (change.userId) {
          const subject = { kind: 'user', userId: change.userId };
          const existing = store.getMember(roomId, subject);
          if (existing) {
            store.updateMember(roomId, subject, { role: change.role, membershipRevision: existing.membershipRevision + 1 });
          }
        }
      }
      for (const logicalAgentId of changed) store.updateMember(roomId, { kind: 'agent', logicalAgentId }, { alias: aliases.get(logicalAgentId) || null });
      store.updateRoom(roomId, { revision: room.revision + 1, updatedAt: timestamp });
      if (addAgentIds.length || removeAgentIds.length || addUserIds.length || removeUserIds.length || roleChanges.length) workspace.onRoomMutation(roomId, 'member-change');
      if(disclosure.mutationId)workspace.completeRoomDisclosureMutation({...disclosureInput,mutationId:disclosure.mutationId},ctx);
    });

    return { ok: true, room: store.getRoomRow(roomId), members: store.listMembers(roomId) };
  }

  async function finalizeMemberRemovals({ roomId } = {}) {
    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const timestamp = isoNow(now());
    const members = store.listMembers(roomId);
    const pending = members.filter((m) => m.status === 'pending_removal');

    for (const member of pending) {
      if (member.subject.kind !== 'agent') continue;
      const { blockers } = await listProjectBlockers({
        roomId,
        logicalAgentId: member.subject.logicalAgentId,
      });
      if (Array.isArray(blockers) && blockers.length > 0) {
        // broker restores the member: KSwarm still depends on it
        store.updateMember(roomId, member.subject, { status: 'active' });
      } else {
        store.updateMember(roomId, member.subject, { status: 'removed', removedAt: timestamp });
      }
    }

    return { ok: true, members: store.listMembers(roomId) };
  }

  function acquireMembershipLease({ roomId, logicalAgentId, operationId } = {}, _systemContext = null) {
    const ctxError = requireVerifiedCtx(_systemContext);
    if (ctxError) return ctxError;
    if (_systemContext.requestSource !== 'system'
      || _systemContext.actor.kind !== 'system'
      || _systemContext.actor.service !== 'kswarm'
      || !hasScope(_systemContext, 'room-membership-lease')) {
      return fail('room_actor_forbidden');
    }
    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const member = store.getMember(roomId, { kind: 'agent', logicalAgentId });
    if (!member || member.status !== 'active') {
      if (member?.status === 'pending_removal') {
        return fail('room_member_removal_pending');
      }
      return fail('room_membership_required');
    }

    const timestamp = nowDate(now());
    const lease = {
      token: `lease-${roomId}-${logicalAgentId}-${operationId}-${randomUUID()}`,
      roomId,
      logicalAgentId,
      operationId,
      roomRevision: room.revision,
      expiresAt: new Date(timestamp.getTime() + ROOM_MEMBERSHIP_LEASE_TTL_MS).toISOString(),
      createdAt: timestamp.toISOString(),
    };
    store.insertLease(lease);
    return { ok: true, lease };
  }

  // ---------------------------------------------------------------- messages
  function resolveReplyScope(room, input) {
    if (!input.replyToMessageId) {
      return { scope: input.contextScope ?? { kind: 'room_only' } };
    }
    const parent = store.getMessage(room.roomId, input.replyToMessageId);
    if (!parent) {
      return { error: fail('room_message_not_found', { replyToMessageId: input.replyToMessageId }) };
    }
    const declared = input.contextScope;
    if (declared && declared.kind === 'project') {
      const parentProject = parent.contextScope?.kind === 'project' ? parent.contextScope.projectId : null;
      if (parentProject !== declared.projectId) {
        return { error: fail('room_scope_mismatch', { declared, parent: parent.contextScope }) };
      }
    }
    return { scope: parent.contextScope ?? { kind: 'room_only' } };
  }

  function buildDeliveries(room, message, senderActor, hostParticipantId) {
    const members = activeMembers(room.roomId);
    const deliveries = [];
    const mentionedAgents = new Set(
      (message.mentions ?? [])
        .filter((m) => m.kind === 'agent')
        .map((m) => m.logicalAgentId)
    );
    const mentionAll = (message.mentions ?? []).some((m) => m.kind === 'all');

    for (const member of members) {
      const recipientKey = recipientKeyForActor(member.subject);
      if (!recipientKey) continue;
      const isAgent = member.subject.kind === 'agent';
      let wakeStatus = 'not_requested';
      if (isAgent) {
        if (message.responsePolicy === 'team_once') {
          wakeStatus = 'pending';
        } else if (message.responsePolicy === 'mentioned' && (mentionAll || mentionedAgents.has(member.subject.logicalAgentId))) {
          wakeStatus = 'pending';
        }
      }
      deliveries.push({
        roomMessageId: message.messageId,
        recipientKey,
        logicalRecipientId: isAgent ? member.subject.logicalAgentId : null,
        runtimeParticipantIdSnapshot: isAgent ? hostParticipantId ?? null : null,
        visibilityStatus: 'pending',
        wakeStatus,
      });
    }
    return deliveries;
  }

  function appendMessageAtomic(room, message, deliveries) {
    store.withTransaction(() => {
      store.insertMessage(message);
      for (const delivery of deliveries) {
        store.insertDelivery(delivery);
      }
    });
  }

  function sendScheduledRoomWake(input = {}, ctx = null) {
    const error=requireVerifiedCtx(ctx);if(error)return error;
    if(ctx.requestSource!=='user')return fail('room_actor_forbidden');
    const memberError=requireActiveMember(input.roomId,ctx);if(memberError)return memberError;
    const target=store.listMembers(input.roomId).find(member=>member.status==='active'&&member.subject.kind==='agent'&&member.subject.logicalAgentId===input.targetAgentId);
    if(!target)return fail('room_actor_forbidden');
    if(typeof input.scheduleId!=='string'||!input.scheduleId.trim()||typeof input.text!=='string'||!input.text.trim())return fail('room_input_invalid');
    return sendRoomMessage({roomId:input.roomId,text:input.text,kind:'text',contextScope:{kind:'room_only'},
      sourceRef:{kind:'scheduled_task',scheduleId:input.scheduleId},mentions:[{kind:'agent',logicalAgentId:input.targetAgentId}],
      responsePolicy:'mentioned',idempotencyKey:input.idempotencyKey},
      {...ctx,requestSource:'system',actor:{kind:'system',service:'desktop'},scopes:['room-scheduled-wake-publisher']});
  }
  const ownerAgentRelayAuthorization = Symbol('ownerAgentRelayAuthorization');
  const aimpArtifactAuthorization = Symbol('aimpArtifactAuthorization');
  function sendAimpArtifactMessage(input,ctx) {
    return sendRoomMessage(input,ctx,aimpArtifactAuthorization);
  }
  function sendOwnerAgentRelay(input = {}, ctx = null) {
    const invalid=requireVerifiedCtx(ctx);if(invalid)return invalid;
    if(ctx.requestSource!=='user'||ctx.actor?.kind!=='user')return fail('room_actor_forbidden');
    const source=requireRoom(input.sourceRoomId),target=requireRoom(input.roomId);if(source.ok===false)return source;if(target.ok===false)return target;
    const owns=roomId=>store.listMembers(roomId).some(member=>member.status==='active'&&member.role==='owner'&&member.subject?.kind==='user'&&member.subject.userId===ctx.actor.userId);
    if(source.status!=='active'||target.status!=='active'||!owns(source.roomId)||!owns(target.roomId)||!store.listMembers(source.roomId).some(member=>member.status==='active'&&member.subject?.logicalAgentId===input.logicalAgentId))return fail('room_actor_forbidden');
    const {sourceRoomId,logicalAgentId,...message}=input;
    const actor={...ctx,requestSource:'agent',actor:{kind:'agent',logicalAgentId},allowedLogicalAgentIds:[logicalAgentId]};
    return sendRoomMessage(message,actor,ownerAgentRelayAuthorization);
  }
  function sendRoomMessage(input = {}, ctx = null, relayAuthorization = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    const room = requireRoom(input.roomId);
    if (room.ok === false) return room;

    const kind = input.kind ?? 'text';

    if (ctx.requestSource === 'system') {
      const publisherAllowed = ctx.actor.kind === 'system'
        && ctx.actor.service === 'kswarm'
        && hasScope(ctx, 'room-project-event-publisher')
        && kind === 'project_event'
        || ctx.actor.kind==='system'&&ctx.actor.service==='desktop'&&hasScope(ctx,'room-scheduled-wake-publisher')&&kind==='text'&&input.sourceRef?.kind==='scheduled_task';
      if (!publisherAllowed) return fail('room_actor_forbidden');
    } else {
      const memberError = relayAuthorization===ownerAgentRelayAuthorization?null:requireActiveMember(room.roomId, ctx);
      if (memberError) return memberError;
      if (kind === 'project_event') {
        // users and agents cannot forge project events
        return fail('room_actor_forbidden');
      }
      if (ctx.requestSource === 'agent' && input.responsePolicy === 'team_once') {
        return fail('room_actor_forbidden');
      }
    }

    const idempotencyKey = input.idempotencyKey;
    if (input.sourceRef?.kind === 'bot_introduction' || idempotencyKey === 'bot-introduction') return fail('room_actor_forbidden');
    if((input.sourceRef?.artifactFileId!==undefined||typeof idempotencyKey==='string'&&idempotencyKey.startsWith('aimp-artifact:'))
      &&relayAuthorization!==aimpArtifactAuthorization)return fail('room_actor_forbidden');
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return fail('room_input_invalid', { field: 'idempotencyKey' });
    }

    // identity fields are transport-layer facts, never message payload
    // fields (design §10.3) — their presence is a spoofing attempt.
    if (input.requestSource !== undefined || input.actor !== undefined || input.logicalAgentId !== undefined) {
      return fail('room_actor_identity_mismatch');
    }

    // Bind disclosure to the exact membership/title revision checked by the caller.
    // Synchronous owner mutation: no membership edit can interleave before INSERT.
    if(input.expectedRoomRevision!==undefined&&(!Number.isSafeInteger(input.expectedRoomRevision)||input.expectedRoomRevision!==room.revision))return fail('room_revision_conflict');

    const existing = store.getMessageByIdempotency(room.roomId, idempotencyKey);
    if (existing) {
      // backfill any obligation lost to a torn write (INSERT OR IGNORE)
      const backfill = buildDeliveries(room, existing, existing.sender, ctx.hostParticipantId);
      store.withTransaction(() => {
        for (const delivery of backfill) store.insertDelivery(delivery);
      });
      return fail('room_message_duplicate', { message: existing });
    }

    const roomStateError = requireActiveRoom(room);
    if (roomStateError) return roomStateError;

    const scopeResult = resolveReplyScope(room, input);
    if (scopeResult.error) return scopeResult.error;

    const effectiveNow = nowDate(now());
    const advanceEpoch = ctx.requestSource !== 'agent';
    const message = {
      messageId: `rm-${randomUUID()}`,
      roomId: room.roomId,
      threadId: input.threadId ?? `thread-${room.roomId}`,
      sender: ctx.actor,
      kind,
      text: input.text,
      replyToMessageId: input.replyToMessageId,
      contextScope: scopeResult.scope,
      mentions: Array.isArray(input.mentions) ? input.mentions : [],
      responsePolicy: input.responsePolicy ?? 'none',
      sourceRef: input.sourceRef,
      idempotencyKey,
      roomSequence: 0,
      discussionEpoch: room.discussionEpoch + (advanceEpoch ? 1 : 0),
      createdAt: effectiveNow.toISOString(),
    };

    if (message.responsePolicy === 'mentioned' && message.kind === 'text') {
      // mentions with no policy still default to none — callers must opt in
    }

    store.withTransaction(() => {
      if (advanceEpoch) {
        store.updateRoom(room.roomId, { discussionEpoch: message.discussionEpoch, updatedAt: message.createdAt });
      }
      message.roomSequence = store.nextRoomSequence(room.roomId);
      store.insertMessage(message);
      for (const delivery of buildDeliveries(room, message, ctx.actor, ctx.hostParticipantId)) {
        store.insertDelivery(delivery);
      }
    });

    return { ok: true, message };
  }

  /**
   * design §6.2：向后兼容扩展。afterSequence/beforeSequence/limit 是可选的
   * bounded query 参数；旧调用（仅 { roomId }）保持全量物化语义。
   */
  function listRoomMessages({ roomId, afterSequence, beforeSequence, limit, direction = 'forward' } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const memberError = requireActiveMember(roomId, ctx);
    if (memberError) return memberError;

    const hasBounds = afterSequence !== undefined || beforeSequence !== undefined || limit !== undefined;
    if (!hasBounds) {
      return { ok: true, messages: store.listMessages(roomId) };
    }

    if(!['forward','backward'].includes(direction))return fail('room_history_direction_invalid');
    const messages = store.listMessages(roomId, { afterSequence, beforeSequence, limit, direction });
    const bounds = store.getRoomSequenceBounds(roomId);
    const fromSequence = messages.length > 0 ? messages[0].roomSequence : null;
    const toSequence = messages.length > 0 ? messages[messages.length - 1].roomSequence : null;
    // design §6.2："每次 agent history page read 由 intent-broker 写独立的
    // room_history_read_audits 记录"。此前 recordRoomHistoryReadAudit 只有
    // store 层单元测试覆盖，从未被这条真实分页读取路径调用——只在真正走
    // bounded query（分页语义）时写入，不为无参数的旧全量读取产生噪音记录。
    // actorParticipantId 复用与 sendRoomMessage 等既有 mutation 相同的
    // actor→participant 映射规则（user:<userId> / agent:<logicalAgentId>），
    // 不单独造一套身份编码。
    store.recordRoomHistoryReadAudit({
      roomId,
      actorParticipantId: recipientKeyForActor(ctx.actor),
      fromSequence,
      toSequence,
      requestedLimit: limit ?? null,
      resultCount: messages.length,
    });
    return {
      ok: true,
      messages,
      totalMessages: bounds.totalMessages,
      fromSequence,
      toSequence,
      hasMoreBefore: messages.length > 0 && bounds.minSequence !== null && messages[0].roomSequence > bounds.minSequence,
      hasMoreAfter: messages.length > 0 && bounds.maxSequence !== null && messages[messages.length - 1].roomSequence < bounds.maxSequence,
    };
  }

  function getCollaborationRoom({ roomId } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const systemReader = ctx.requestSource === 'system'
      && ctx.actor.kind === 'system'
      && ctx.actor.service === 'kswarm'
      && hasScope(ctx, 'room-read');
    if (!systemReader) {
      const memberError = requireActiveMember(roomId, ctx);
      if (memberError) return memberError;
    }

    return { ok: true, ...snapshotWithMembers(room), requiredProtocol: workspace.requiresProtocol(roomId) ? 'room_workspace_v1' : null, messages: store.listMessages(roomId) };
  }

  function listCollaborationRooms(_input = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;
    if (ctx.requestSource !== 'user') return fail('room_actor_forbidden');

    const rooms = store.listRoomSummaries().filter((room) => {
      const member = store.getMember(room.roomId, ctx.actor);
      return member && member.status === 'active';
    });
    return { ok: true, rooms };
  }

  // ---------------------------------------------------------------- cursors
  function markRoomSeen({ roomId, lastSeenRoomSequence } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    if (ctx.requestSource !== 'user') {
      // agent consumption advances via wake acks, not the UI seen API
      return fail('room_actor_identity_mismatch');
    }

    const room = requireRoom(roomId);
    if (room.ok === false) return room;

    const memberError = requireActiveMember(roomId, ctx);
    if (memberError) return memberError;

    const recipientKey = recipientKeyForActor(ctx.actor);
    const cursor = store.advanceCursor(roomId, recipientKey, Number(lastSeenRoomSequence) || 0);
    return { ok: true, cursor };
  }

  function getRecipientCursor({ roomId, recipientKey } = {}) {
    return store.getCursor(roomId, recipientKey);
  }

  // ---------------------------------------------------------------- wake claims
  /**
   * design §6.2 RoomHistoryReadCapability：agent-only、claim-token-bound 的
   * 历史分页读取，比 listRoomMessages（宽松 ctx，desktop UI 全量/分页读取）
   * 更严格。不接受 ctx——只信任 claim token 自身编码的
   * roomMessageId|logicalAgentId|discussionEpoch|leaseUntil，并要求：
   *   - token 派生的 roomId 与请求 roomId 完全一致（防止跨 Room 使用同一
   *     token）；
   *   - delivery.claimToken 精确匹配、wakeStatus==='claimed'（尚未 settle）；
   *   - member/room 处于 active 状态，且 discussion epoch 与 token 编码时
   *     完全一致——不给 grace period（这是 active execution 期间的读取，
   *     不是 completeWake 的 settlement，room_delivery_conflict/
   *     room_archived 立即拒绝，不做"lease 未到期就放行"的宽松判断）。
   */
  function listRoomMessagesPage({ claimToken, roomId, afterSequence, beforeSequence, limit } = {}) {
    if (typeof claimToken === 'string') { const checked = workspace.validateWake(claimToken); if (!checked.ok) return checked; }
    if (typeof claimToken !== 'string' || !claimToken.includes('|')) {
      return fail('room_input_invalid', { field: 'claimToken' });
    }
    const [tokenRoomMessageId, tokenLogicalAgentId, tokenEpochRaw] = claimToken.split('|');

    const delivery = store.getDelivery(tokenRoomMessageId, `agent:${tokenLogicalAgentId}`);
    if (!delivery || delivery.claimToken !== claimToken) {
      return fail('room_delivery_conflict');
    }
    if (delivery.wakeStatus !== 'claimed') {
      return fail('room_delivery_conflict', { wakeStatus: delivery.wakeStatus });
    }

    const sourceMessage = store.getMessageById(tokenRoomMessageId);
    if (!sourceMessage) return fail('room_message_not_found');

    // 防止用一个 Room 的 token 读取另一个 Room 的历史：token 派生的 roomId
    // 必须与请求 roomId 完全一致，不做任何"信任请求方声明"的捷径。
    if (sourceMessage.roomId !== roomId) {
      return fail('room_actor_forbidden');
    }

    const room = store.getRoomRow(sourceMessage.roomId);
    if (!room || room.deletedAt || room.sharedWorkspaceId || room.status !== 'active') {
      return fail('room_archived');
    }

    const member = store.getMember(room.roomId, { kind: 'agent', logicalAgentId: tokenLogicalAgentId });
    if (!member || member.status !== 'active') {
      return fail('room_membership_required');
    }

    const tokenEpoch = Number.parseInt(tokenEpochRaw, 10);
    if (!Number.isFinite(tokenEpoch) || tokenEpoch !== room.discussionEpoch) {
      return fail('room_delivery_conflict', { reason: 'stale_epoch' });
    }

    const sourceScope=sourceMessage.contextScope??{kind:'room_only'};
    const scoped=store.listMessages(roomId).filter(message=>{
      const scope=message.contextScope??{kind:'room_only'};
      return scope.kind===sourceScope.kind&&(scope.kind!=='project'||scope.projectId===sourceScope.projectId);
    });
    const effectiveLimit=Number.isInteger(limit)&&limit>0?Math.min(limit,200):50;
    const messages=scoped.filter(message=>(!Number.isInteger(afterSequence)||message.roomSequence>afterSequence)&&(!Number.isInteger(beforeSequence)||message.roomSequence<beforeSequence)).slice(0,effectiveLimit);
    const bounds={totalMessages:scoped.length,minSequence:scoped[0]?.roomSequence??null,maxSequence:scoped.at(-1)?.roomSequence??null};
    const fromSequence = messages.length > 0 ? messages[0].roomSequence : null;
    const toSequence = messages.length > 0 ? messages[messages.length - 1].roomSequence : null;

    store.recordRoomHistoryReadAudit({
      roomId,
      actorParticipantId: `agent:${tokenLogicalAgentId}`,
      fromSequence,
      toSequence,
      requestedLimit: limit ?? null,
      resultCount: messages.length,
    });

    return {
      ok: true,
      messages,
      totalMessages: bounds.totalMessages,
      fromSequence,
      toSequence,
      hasMoreBefore: messages.length > 0 && bounds.minSequence !== null && messages[0].roomSequence > bounds.minSequence,
      hasMoreAfter: messages.length > 0 && bounds.maxSequence !== null && messages[messages.length - 1].roomSequence < bounds.maxSequence,
    };
  }

  const workspaceWakeAuthorization = Symbol('workspaceWakeAuthorization');
  function claimWake({ roomMessageId, logicalAgentId, hostParticipantId } = {}, ctx = null, internalAuthorization = null) {
    const sourceRoom = typeof roomMessageId === 'string' ? store.getMessageById(roomMessageId)?.roomId : null;
    if (sourceRoom && workspace.requiresProtocol(sourceRoom) && internalAuthorization !== workspaceWakeAuthorization) return fail('workspace_protocol_required');
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;

    if (ctx.requestSource !== 'agent' || ctx.actor.logicalAgentId !== logicalAgentId) {
      return fail('room_actor_identity_mismatch');
    }

    const delivery = store.getDelivery(roomMessageId, `agent:${logicalAgentId}`);
    if (!delivery) return fail('room_not_found', { roomMessageId });

    const message = store.getMessageById(roomMessageId);
    const room = getRoom(message.roomId);
    if (!room) return fail('room_not_found');

    const member = store.getMember(room.roomId, { kind: 'agent', logicalAgentId });
    if (!member || member.status !== 'active') {
      return fail('room_membership_required');
    }
    if (room.status !== 'active') {
      return fail('room_archived');
    }
    if (delivery.wakeStatus !== 'pending') {
      return fail('room_delivery_conflict', { wakeStatus: delivery.wakeStatus });
    }

    const effectiveNow = nowDate(now());
    const leaseUntil = new Date(effectiveNow.getTime() + wakeClaimGraceMs).toISOString();
    const claimToken = `${roomMessageId}|${logicalAgentId}|${message?.discussionEpoch ?? room.discussionEpoch}|${leaseUntil}`;

    store.updateDelivery(roomMessageId, `agent:${logicalAgentId}`, {
      wakeStatus: 'claimed',
      claimLeaseUntil: leaseUntil,
      claimToken,
      runtimeParticipantIdSnapshot: hostParticipantId ?? delivery.runtimeParticipantIdSnapshot,
    });

    return { ok: true, claimToken, claimLeaseUntil: leaseUntil, roomId: room.roomId };
  }

  async function completeWake({ claimToken, reply, now: nowOverride } = {}) {
    if (typeof claimToken !== 'string' || !claimToken.includes('|')) {
      return fail('room_input_invalid', { field: 'claimToken' });
    }
    const workspaceCheck = workspace.validateWake(claimToken);
    if (!workspaceCheck.ok) return workspaceCheck;
    const [roomMessageId, logicalAgentId, epoch, leaseUntil] = claimToken.split('|');

    const delivery = store.getDelivery(roomMessageId, `agent:${logicalAgentId}`);
    if (!delivery || delivery.claimToken !== claimToken) {
      return fail('room_delivery_conflict');
    }
    if (delivery.wakeStatus !== 'claimed') {
      return fail('room_delivery_conflict', { wakeStatus: delivery.wakeStatus });
    }

    const sourceMessage = store.getMessageById(roomMessageId);
    const room = getRoom(sourceMessage.roomId);
    if (!room) return fail('room_not_found');
    const effectiveNow = nowDate(nowOverride ?? now());
    const member = store.getMember(room.roomId, { kind: 'agent', logicalAgentId });
    const activeExecutionContext = room.status === 'active' && member?.status === 'active';
    const claimEpoch = Number.parseInt(epoch, 10);

    if (activeExecutionContext && Number.isFinite(claimEpoch) && claimEpoch !== room.discussionEpoch) {
      store.withTransaction(() => {
        store.updateDelivery(roomMessageId, delivery.recipientKey, { wakeStatus: 'failed' });
        store.insertAudit({
          roomId: sourceMessage.roomId,
          roomMessageId,
          logicalAgentId,
          outcome: 'stale_epoch',
          detail: {
            replyText: reply?.text ?? null,
            claimEpoch,
            currentEpoch: room.discussionEpoch,
            reason: 'discussion_epoch_advanced',
          },
          createdAt: effectiveNow.toISOString(),
        });
      });
      return fail('room_delivery_conflict', { settled: 'stale_epoch' });
    }

    if (!activeExecutionContext && new Date(leaseUntil).getTime() < effectiveNow.getTime()) {
      // The fixed lease is a settlement grace deadline after archive/removal,
      // not an execution timeout for an otherwise active room member.
      store.withTransaction(() => {
        store.updateDelivery(roomMessageId, delivery.recipientKey, { wakeStatus: 'failed' });
        store.insertAudit({
          roomId: sourceMessage.roomId,
          roomMessageId,
          logicalAgentId,
          outcome: 'grace_expired',
          detail: { replyText: reply?.text ?? null, reason: 'claim_lease_expired' },
          createdAt: effectiveNow.toISOString(),
        });
      });
      return fail('room_archived', { settled: 'grace_expired' });
    }

    const agentActor = { kind: 'agent', logicalAgentId };
    const timestamp = effectiveNow.toISOString();
    const replyMessage = {
      messageId: `rm-${randomUUID()}`,
      roomId: sourceMessage.roomId,
      threadId: `thread-${sourceMessage.roomId}`,
      sender: agentActor,
      kind: reply?.kind === 'pass' ? 'system' : 'text',
      text: reply?.kind === 'pass' ? undefined : reply?.text,
      contextScope: sourceMessage.contextScope ?? { kind: 'room_only' },
      mentions: [],
      responsePolicy: 'none',
      idempotencyKey: `wake:${claimToken}`,
      roomSequence: 0,
      discussionEpoch: Number.isFinite(claimEpoch) ? claimEpoch : room.discussionEpoch,
      createdAt: timestamp,
    };

    store.withTransaction(() => {
      replyMessage.roomSequence = store.nextRoomSequence(sourceMessage.roomId);
      store.insertMessage(replyMessage);
      for (const member of activeMembers(sourceMessage.roomId)) {
        const recipientKey = recipientKeyForActor(member.subject);
        if (!recipientKey) continue;
        store.insertDelivery({
          roomMessageId: replyMessage.messageId,
          recipientKey,
          logicalRecipientId: member.subject.kind === 'agent' ? member.subject.logicalAgentId : null,
          visibilityStatus: 'pending',
          wakeStatus: 'not_requested',
        });
      }
      store.updateDelivery(roomMessageId, delivery.recipientKey, { wakeStatus: 'completed' });
    });

    return { ok: true, message: replyMessage };
  }

  function listPendingWakeObligations({ logicalAgentId } = {}) {
    const deliveries = store.listDeliveriesByRecipient({
      recipientKey: `agent:${logicalAgentId}`,
      wakeStatus: 'pending',
    });
    const obligations = deliveries
      .map((delivery) => {
        const message = store.getMessageById(delivery.roomMessageId);
        if (!message) return null;
        const room = store.getRoomRow(message.roomId);
        if (!room || room.deletedAt || room.sharedWorkspaceId || room.status !== 'active') return null;
        return { roomMessageId: delivery.roomMessageId, roomId: message.roomId, roomSequence: message.roomSequence };
      })
      .filter(Boolean);
    return { ok: true, obligations };
  }

  function listDeliveries({ roomMessageId } = {}) {
    return store.listDeliveries(roomMessageId);
  }

  function listExecutionAudit({ roomId } = {}) {
    return { ok: true, entries: store.listAudit(roomId) };
  }

  // ---------------------------------------------------------------- discussion
  function cancelDiscussion({ roomId, expectedRoomRevision, requestId } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx); if (ctxError) return ctxError;
    if (ctx.requestSource !== 'user') return fail('room_actor_forbidden');
    const current = requireRoom(roomId); if (current.ok === false) return current;
    const ownerError = requireActiveOwner(roomId, ctx); if (ownerError) return ownerError;
    if (typeof requestId !== 'string' || !requestId.trim()) return fail('room_input_invalid');
    const previousCancellation=store.db.prepare('SELECT 1 FROM room_workspace_records WHERE kind=? AND record_key=?').get('discussion-cancel',`${roomId}:${requestId}`);
    if(previousCancellation)return {ok:true,...snapshotWithMembers(current)};
    if(expectedRoomRevision!==undefined&&expectedRoomRevision!==current.revision)return fail('room_revision_conflict');
    const disclosureInput={roomId,expectedRoomRevision:current.revision,kind:'discussion-cancel',payload:{requestId}};
    const disclosure=workspace.prepareRoomDisclosureMutation(disclosureInput,ctx);
    if(!disclosure.ok)return disclosure;
    if(disclosure.blocked)return fail('disclosure_revocation_pending',{mutationId:disclosure.mutationId});
    return store.withTransaction(() => {
      if(store.getRoomRow(roomId).revision!==current.revision)throw new Error('room_revision_conflict');
      const key = `${roomId}:${requestId}`;
      const existing = store.db.prepare('SELECT value_json FROM room_workspace_records WHERE kind=? AND record_key=?').get('discussion-cancel', key);
      if (existing) return { ok: true, ...snapshotWithMembers(store.getRoomRow(roomId)) };
      if (expectedRoomRevision !== undefined && expectedRoomRevision !== current.revision) return fail('room_revision_conflict');
      store.updateRoom(roomId, { revision: current.revision + 1, discussionEpoch: current.discussionEpoch + 1, updatedAt: isoNow(now()) });
      for (const message of store.listMessages(roomId)) {
        for (const delivery of store.listDeliveries(message.messageId)) {
          if (delivery.wakeStatus === 'pending') store.updateDelivery(message.messageId, delivery.recipientKey, { wakeStatus: 'cancelled' });
        }
      }
      workspace.onRoomMutation(roomId, 'discussion-cancel');
      const roomSequence = store.nextRoomSequence(roomId);
      store.db.prepare('INSERT INTO room_workspace_records(kind,record_key,room_id,value_json) VALUES(?,?,?,?)').run('discussion-cancel', key, roomId, JSON.stringify({ requestId, roomSequence, actor: ctx.actor, at: isoNow(now()) }));
      if(disclosure.mutationId)workspace.completeRoomDisclosureMutation({...disclosureInput,mutationId:disclosure.mutationId},ctx);
      return { ok: true, ...snapshotWithMembers(store.getRoomRow(roomId)), roomSequence };
    });
  }

  function startTeamDiscussion({ roomId, topic, expectedRoomRevision } = {}, ctx = null) {
    const ctxError = requireVerifiedCtx(ctx);
    if (ctxError) return ctxError;
    if (ctx.requestSource !== 'user') return fail('room_actor_forbidden');

    const result = sendRoomMessage({
      roomId,
      text: topic ?? '团队讨论',
      responsePolicy: 'team_once',
      idempotencyKey: `discussion:${expectedRoomRevision ?? 'x'}:${randomUUID()}`,
    }, ctx);
    if (result.ok === false) return result;
    return { ok: true, discussion: { roomId, causationMessageId: result.message.messageId } };
  }

  function getDiscussionEpoch({ roomId } = {}) {
    const room = getRoom(roomId);
    return room?.discussionEpoch ?? 0;
  }

  async function sweepRuntimePresence() {
    // presence sweeps manage runtime transport addresses only; logical room
    // obligations are durable and intentionally untouched (design §6.3).
    return { ok: true };
  }

  function close() {
    store.close();
  }

  workspace.recoverWake = (input = {}, ctx = null) => {
    const checked = workspace.authorizeWakeAbandon(input, ctx);
    if (!checked.ok) return checked;
    const grant = checked.authorization;
    const source = store.getMessageById(grant.roomMessageId);
    const delivery = store.getDelivery(grant.roomMessageId, `agent:${grant.logicalAgentId}`);
    if (!delivery || delivery.claimToken !== input.claimToken) return fail('room_delivery_conflict');
    return { ok: true, wake: { roomId: grant.roomId, roomMessageId: grant.roomMessageId, logicalAgentId: grant.logicalAgentId,
      contextScope: source.contextScope ?? { kind: 'room_only' }, wakeStatus: delivery.wakeStatus } };
  };
  workspace.abandonWake = (input = {}, ctx = null) => {
    const checked = workspace.authorizeWakeAbandon(input, ctx);
    if (!checked.ok) return checked;
    return store.withTransaction(() => {
      const grant = checked.authorization;
      const delivery = store.getDelivery(grant.roomMessageId, `agent:${grant.logicalAgentId}`);
      if (!delivery || delivery.claimToken !== input.claimToken) return fail('room_delivery_conflict');
      if (delivery.wakeStatus === 'failed') return { ok: true, wakeStatus: 'failed' };
      if (delivery.wakeStatus === 'completed') return { ok: true, wakeStatus: 'completed' };
      if (delivery.wakeStatus !== 'claimed') return fail('room_delivery_conflict');
      store.updateDelivery(grant.roomMessageId, delivery.recipientKey, { wakeStatus: 'failed' });
      store.insertAudit({ roomId: grant.roomId, roomMessageId: grant.roomMessageId, logicalAgentId: grant.logicalAgentId,
        outcome: 'execution_failed', detail: { reason: 'execution_failed' }, createdAt: nowDate(now()).toISOString() });
      return { ok: true, wakeStatus: 'failed' };
    });
  };
  workspace.claimWake = (input = {}, ctx = null) => {
    const checked = workspace.authorizeWake(input, ctx);
    if (!checked.ok) return checked;
    return store.withTransaction(() => {
      const result = claimWake(input, ctx, workspaceWakeAuthorization);
      if (result.ok) workspace.recordWake(result.claimToken, checked.authorization);
      return result;
    });
  };
  return {
    workspace,
    shared,
    isSharedRoom: roomId => Boolean(store.getRoomRow(roomId)?.sharedWorkspaceId),
    getRoomMembership({roomId}={},ctx=null){
      const invalid=requireVerifiedCtx(ctx);if(invalid)return invalid;
      const room=requireRoom(roomId);if(room.ok===false)return room;
      const memberError=ctx.actor.kind==='system'&&hasScope(ctx,'room-read')?null:requireActiveMember(roomId,ctx);
      return memberError??{ok:true,...snapshotWithMembers(room)};
    },
    cancelDiscussion,
    createRoom,
    archiveRoom,
    updateRoomMetadata,
    deleteRoom,
    settleArchiveGrace,
    updateRoomMembers,
    finalizeMemberRemovals,
    acquireMembershipLease,
    sendRoomMessage,
    sendAimpArtifactMessage,
    sendOwnerAgentRelay,
    sendScheduledRoomWake,
    listRoomMessages,
    listRoomMessagesPage,
    getCollaborationRoom,
    listCollaborationRooms,
    markRoomSeen,
    getRecipientCursor,
    claimWake,
    completeWake,
    listPendingWakeObligations,
    listDeliveries,
    listExecutionAudit,
    startTeamDiscussion,
    getDiscussionEpoch,
    sweepRuntimePresence,
    close,
  };
}
