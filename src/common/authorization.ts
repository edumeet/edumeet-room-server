import { Peer } from '../Peer';
import Room from '../Room';
import { ManagedGroup, ManagedGroupRole, ManagedGroupUser, ManagedRole, ManagedRolePermission, ManagedRoom, ManagedRoomOwner, ManagedUserRole, MediaSourceType, RoomRole, RoomSettings } from './types';
import { Logger } from 'edumeet-common';
import { botProfile } from './botProfile';

const logger = new Logger('authorization');

/* eslint-disable no-unused-vars */
export enum Permission {
	// The role(s) will gain access to the room even if it is locked (!)
	BYPASS_ROOM_LOCK = 'BYPASS_ROOM_LOCK',
	// The role(s) have permission to lock/unlock a room
	CHANGE_ROOM_LOCK = 'CHANGE_ROOM_LOCK',
	// The role(s) have permission to promote a peer from the lobby
	PROMOTE_PEER = 'PROMOTE_PEER',
	// The role(s) have permission to give/remove other peers roles
	MODIFY_ROLE = 'MODIFY_ROLE',
	// The role(s) have permission to send chat messages
	SEND_CHAT = 'SEND_CHAT',
	// The role(s) have permission to moderate chat
	MODERATE_CHAT = 'MODERATE_CHAT',
	// The role(s) have permission to share audio
	SHARE_AUDIO = 'SHARE_AUDIO',
	// The role(s) have permission to share video
	SHARE_VIDEO = 'SHARE_VIDEO',
	// The role(s) have permission to share screen
	SHARE_SCREEN = 'SHARE_SCREEN',
	// The role(s) have permission to produce extra video
	SHARE_EXTRA_VIDEO = 'SHARE_EXTRA_VIDEO',
	// The role(s) have permission to share files
	SHARE_FILE = 'SHARE_FILE',
	// The role(s) have permission to moderate files
	MODERATE_FILES = 'MODERATE_FILES',
	// The role(s) have permission to moderate room (e.g. kick user)
	MODERATE_ROOM = 'MODERATE_ROOM',
	// The role(s) have permission to local record room
	LOCAL_RECORD_ROOM = 'LOCAL_RECORD_ROOM',
	// The role(s) have permission to create rooms
	CREATE_ROOM = 'CREATE_ROOM',
	// The role(s) have permission to join/leave rooms
	CHANGE_ROOM = 'CHANGE_ROOM',
}

export const allPermissions = Object.values(Permission);

// The room whose settings apply: a breakout room has those of the room it belongs to.
export const mainRoom = (room: Room | { parent: Room }): Room => ('parent' in room ? room.parent : room);

export const isAllowed = (room: Room, peer: Peer) => {
	if (room.locked && !peer.hasPermission(Permission.BYPASS_ROOM_LOCK))
		return false;

	return true;
};

// The media kind and the permission of every source, for producing and for revoking alike.
const sourceRules = new Map<string, { kind: string; permission: Permission }>([
	[ MediaSourceType.MIC, { kind: 'audio', permission: Permission.SHARE_AUDIO } ],
	[ MediaSourceType.SCREENAUDIO, { kind: 'audio', permission: Permission.SHARE_AUDIO } ],
	[ MediaSourceType.WEBCAM, { kind: 'video', permission: Permission.SHARE_VIDEO } ],
	[ MediaSourceType.SCREEN, { kind: 'video', permission: Permission.SHARE_SCREEN } ],
	[ MediaSourceType.EXTRAVIDEO, { kind: 'video', permission: Permission.SHARE_EXTRA_VIDEO } ],
	[ MediaSourceType.EXTRAAUDIO, { kind: 'audio', permission: Permission.SHARE_EXTRA_VIDEO } ],
]);

export const mayProduce = (peer: Peer, source: unknown, kind: unknown): boolean => {
	const rule = sourceRules.get(source as string);

	return rule !== undefined && rule.kind === kind && peer.hasPermission(rule.permission);
};

export const permittedProducer = (source: MediaSourceType, kind: unknown, peer: Peer) => {
	const rule = sourceRules.get(source);

	if (!rule)
		throw new Error('invalid producer source');

	if (rule.kind !== kind)
		throw new Error('invalid producer kind');

	if (!peer.hasPermission(rule.permission))
		throw new Error('peer not authorized');
};

// The moderator of an unmanaged room gets every permission except BYPASS_ROOM_LOCK, which only a
// signed-in peer gets, as a tenant admin could have disabled unmanaged rooms
const unmanagedModeratorPermissions = (peer: Peer): Permission[] => (peer.managedId
	? allPermissions
	: allPermissions.filter((p) => p !== Permission.BYPASS_ROOM_LOCK));

// An unmanaged room has no owner, so its first participant is its moderator. When the last
// moderator leaves, the participant who has been in the room longest becomes moderator instead,
// so a room is never left without one: the default role gives the others no moderation rights.
// Whoever holds MODERATE_ROOM counts as a moderator, also one granted it during the meeting.
// A peer still joining counts too, as it may be the first participant, made moderator when it
// arrived; joinPeer() runs this again when it is in, in case the last moderator left meanwhile.
export const ensureUnmanagedModerator = (room: Room): void => {
	if (room.closed || room.managedId) return;

	const isModerator = (p: Peer) => !p.headless && p.hasPermission(Permission.MODERATE_ROOM);

	if ([ ...room.pendingPeers.items, ...room.peers.items ].some(isModerator)) return;

	const next = room.participants[0];

	if (!next) return;

	logger.debug({ peerId: next.id }, 'ensureUnmanagedModerator() no moderator left, passing moderation on');

	const hadPromotePermission = next.hasPermission(Permission.PROMOTE_PEER);
	const permissions = [ ...new Set([ ...next.permissions, ...unmanagedModeratorPermissions(next) ]) ];

	next.permissions = room.disableUnmanaged
		? permissions.filter((p) => p !== Permission.BYPASS_ROOM_LOCK)
		: permissions;

	// The new moderator is now the one to let in those who wait in the lobby
	if (!hadPromotePermission)
		next.notify({ method: 'parkedPeers', data: { lobbyPeers: room.lobbyPeers.items.map((p) => (p.peerInfo)) } });

	// Tells everyone, the new moderator included, that moderation was passed on and to whom
	room.notifyPeers('moderatorHandover', { peerId: next.id });
};

// What a peer waiting in the lobby of an unmanaged room holds: the default role, nothing of a
// moderator's. Who comes first to a locked room with nobody in it is not its moderator, and the
// rights would otherwise go in with it when someone lets it in.
export const lobbyPermissions = (room: Room): string[] => {
	const permissions = room.defaultRole?.permissions.map((p) => p.name) ?? [];

	return room.disableUnmanaged ? permissions.filter((p) => p !== Permission.BYPASS_ROOM_LOCK) : permissions;
};

/**
 * Reads the groups of the peer's user while the room has group roles, and returns the promise
 * when it reads them. A failed read leaves the groups the peer had.
 */
export const loadPeerGroups = (room: Room, peer: Peer): Promise<void> | undefined => {
	const userId = peer.managedId;

	if (!userId) {
		peer.groupIds = [];

		return;
	}

	if (peer.headless || !room.loadGroupIds || room.groupRoles.length === 0) return;

	return Promise.resolve(room.loadGroupIds(userId)).then((groupIds) => {
		// Signed in as someone else meanwhile: that sign-in reads its own groups.
		if (groupIds && peer.managedId === userId) peer.groupIds = [ ...groupIds ];
	}, (err) => {
		logger.warn({ err }, 'loadPeerGroups() groups not read, the peer keeps the groups it had');
	});
};

/**
 * Reads the groups of the peer's user without waiting for them, and gives the peer the rights
 * of the group roles it turns out to have.
 */
export const refreshPeerGroups = (room: Room, peer: Peer, promoteFromLobby: boolean): void => {
	const userId = peer.managedId;
	const inRoleGroup = () => room.groupRoles.some((gr) => peer.groupIds.includes(gr.groupId));
	const wasInRoleGroup = inRoleGroup();

	loadPeerGroups(room, peer)
		?.then(() => {
			if (peer.closed || peer.managedId !== userId) return;
			// The read can give a group with a role here, or take one away.
			if (!wasInRoleGroup && !inRoleGroup()) return;

			updatePeerPermissions(room, peer, promoteFromLobby && room.lobbyPeers.has(peer));
		})
		.catch((err) => logger.warn({ err }, 'refreshPeerGroups() permissions not updated'));
};

export const updatePeerPermissions = (room: Room, peer: Peer, inLobby = false, isReconnect = false): void => {
	if (peer.headless) {
		peer.permissions = [ ...(peer.botVerified ? botProfile.verifiedPermissions : botProfile.permissions) ];

		return;
	}

	const hadPromotePermission = peer.hasPermission(Permission.PROMOTE_PEER);
	const defaultPermissions = room.defaultRole?.permissions.map((p) => p.name) ?? [];
	let shouldPromote = false;
	let shouldGiveLobbyPeers = false;

	if (room.managedId) { // managed rooms
		logger.debug({ roomManagedId: room.managedId }, 'Is managed room');

		if (room.owners.find((o) => o.userId === peer.managedId)) { // Owner gets everything
			peer.permissions = allPermissions;

			shouldPromote = inLobby;
			shouldGiveLobbyPeers = !hadPromotePermission;
		} else {
			let currentPermissions = peer.permissions;

			if (!isReconnect)
				currentPermissions = [];

			// Find the user roles the peer has, and get the roles for those user roles
			const userPermissions = room.userRoles
				.filter((ur) => ur.userId === peer.managedId)
				.map((ur) => ur.role.permissions.map((p) => p.name))
				.flat();
			// Find the groups the peer is in, and get the roles for those groups
			const groupPermissions = room.groupRoles
				.filter((gr) => peer.groupIds.includes(gr.groupId))
				.map((gr) => gr.role.permissions.map((p) => p.name))
				.flat();

			// Combine and remove duplicates
			peer.permissions = [ ...new Set([ ...currentPermissions, ...userPermissions, ...groupPermissions, ...defaultPermissions ]) ];

			shouldPromote = inLobby && peer.hasPermission(Permission.BYPASS_ROOM_LOCK);
			shouldGiveLobbyPeers = !hadPromotePermission && peer.hasPermission(Permission.PROMOTE_PEER);
		}
	} else if (room.participants.length === 0) { // unmanaged rooms - fake admin
		logger.debug('Is unmanaged room - first peer');

		// Combine and remove duplicates.
		// We combine as in default permissions BYPASS_ROOM_LOCK might be added
		peer.permissions = [ ...new Set([ ...unmanagedModeratorPermissions(peer), ...defaultPermissions ]) ];

		// Ensure disableUnmanaged can't be bypassed via a defaultRole that includes BYPASS_ROOM_LOCK
		if (room.disableUnmanaged)
			peer.permissions = peer.permissions.filter((p) => p !== Permission.BYPASS_ROOM_LOCK);

		shouldPromote = inLobby && peer.hasPermission(Permission.BYPASS_ROOM_LOCK);
		shouldGiveLobbyPeers = !hadPromotePermission && peer.hasPermission(Permission.PROMOTE_PEER);
	} else { // unmanaged rooms - default
		logger.debug('Is unmanaged room - further peer');
	
		// Combine defaultPermissions with current permissions
		// We combine as user might logged in while in room, so if he is unmanaged admin from if above, he has to keep the permissions
		peer.permissions = [ ...new Set([ ...peer.permissions, ...defaultPermissions ]) ];

		// Ensure disableUnmanaged can't be bypassed via a defaultRole that includes BYPASS_ROOM_LOCK
		if (room.disableUnmanaged)
			peer.permissions = peer.permissions.filter((p) => p !== Permission.BYPASS_ROOM_LOCK);

		shouldPromote = inLobby && peer.hasPermission(Permission.BYPASS_ROOM_LOCK);
		shouldGiveLobbyPeers = !hadPromotePermission && peer.hasPermission(Permission.PROMOTE_PEER);
	}

	// A peer in the lobby of an unmanaged room that cannot pass the lock stays there: with the
	// default role only.
	if (!room.managedId && inLobby && !peer.hasPermission(Permission.BYPASS_ROOM_LOCK)) {
		peer.permissions = lobbyPermissions(room);
		shouldGiveLobbyPeers = false;
	}

	logger.debug({ peerPermissions: peer.permissions }, 'Final peer permissions');

	if (shouldPromote) return room.promotePeer(peer); // We return here because the peer will get the lobbyPeers when it joins

	// Only a peer that is in the room can keep a lobby list current: promotions and departures in the
	// lobby are announced to room peers alone. A peer that is about to be parked, or waits in the
	// lobby, would carry a list of the people waiting beside it into the room and never hear that
	// they were let in. It gets the list from its join response instead.
	if (shouldGiveLobbyPeers && room.peers.items.includes(peer))
		peer.notify({ method: 'parkedPeers', data: { lobbyPeers: room.lobbyPeers.items.map((p) => (p.peerInfo)) } });
};

// An event for a managed room is applied only to a live room of the same tenant.
export const sameTenant = (room: Room, managedRoom: Pick<ManagedRoom, 'tenantId'>): boolean =>
	String(room.tenantId) === String(managedRoom.tenantId);

/**
 * A live room is opened as a managed or an unmanaged room and stays that. When the management
 * server says something else now, the room is closed and the next connection opens it as
 * what it is now:
 * - an unmanaged room whose name a managed room has taken since. Its first participant is
 *   moderator, and the managed room's lock, owners, roles and meeting tokens do not apply
 *   to it, so whoever opened the name first would hold the managed room's meetings.
 * - a managed room that was deleted. It would go on under the id of a room that is gone.
 *
 * managedId is the id of the managed room that has the live room's name now, undefined when
 * there is none. Returns whether the room was closed.
 */
export const closeIfReclassified = (room: Room, managedId: string | undefined): boolean => {
	if (room.closed || room.managedId === managedId) return false;

	logger.debug('closeIfReclassified() closing [id: %s, was: %s, is: %s]', room.id, room.managedId, managedId);

	// As when the last participant ends the meeting; those not in the room yet are disconnected.
	room.notifyPeers('escapeMeeting', {});
	room.close();

	return true;
};

// rooms is ServerManager.rooms, with its keys.
export const managedRoomCreated = (rooms: Map<string, Room>, managedRoom: Pick<ManagedRoom, 'id' | 'name' | 'tenantId'>): boolean => {
	const room = rooms.get(`${managedRoom.tenantId}/${managedRoom.name}`);

	return Boolean(room) && closeIfReclassified(room as Room, String(managedRoom.id));
};

export const managedRoomRemoved = (managedRooms: Map<string, Room>, managedRoom: Pick<ManagedRoom, 'id'>): boolean => {
	const room = managedRooms.get(String(managedRoom.id));

	return Boolean(room) && closeIfReclassified(room as Room, undefined);
};

export const updateRoom = (room: Room, managedRoom: ManagedRoom): void => {
	// The room stays bound to its meeting while the flag is off: switched on again, it still
	// admits that meeting's latecomers and keeps the meeting's token valid while in use.
	room.meetingsOnly = Boolean(managedRoom.meetingsOnly);
	room.locked = managedRoom.locked;
	room.chatEnabled = managedRoom.chatEnabled;
	room.filesharingEnabled = managedRoom.filesharingEnabled;
	room.raiseHandEnabled = managedRoom.raiseHandEnabled;
	room.reactionsEnabled = managedRoom.reactionsEnabled;
	room.localRecordingEnabled = managedRoom.localRecordingEnabled;
	room.breakoutsEnabled = managedRoom.breakoutsEnabled;
	room.maxActiveVideos = managedRoom.maxActiveVideos;

	// TODO: handle defaultRole changing

	const managedSettings: RoomSettings = {
		logo: managedRoom.logo,
		background: managedRoom.background,

		// Video settings
		videoCodec: managedRoom.videoCodec,
		simulcast: managedRoom.simulcast,
		videoResolution: managedRoom.videoResolution,
		videoFramerate: managedRoom.videoFramerate,

		// Audio settings
		audioCodec: managedRoom.audioCodec,
		autoGainControl: managedRoom.autoGainControl,
		echoCancellation: managedRoom.echoCancellation,
		noiseSuppression: managedRoom.noiseSuppression,
		sampleRate: managedRoom.sampleRate,
		channelCount: managedRoom.channelCount,
		sampleSize: managedRoom.sampleSize,
		opusStereo: managedRoom.opusStereo,
		opusDtx: managedRoom.opusDtx,
		opusFec: managedRoom.opusFec,
		opusPtime: managedRoom.opusPtime,
		opusMaxPlaybackRate: managedRoom.opusMaxPlaybackRate,

		// Screen sharing settings
		screenSharingCodec: managedRoom.screenSharingCodec,
		screenSharingSimulcast: managedRoom.screenSharingSimulcast,
		screenSharingResolution: managedRoom.screenSharingResolution,
		screenSharingFramerate: managedRoom.screenSharingFramerate
	};

	room.settings = managedSettings;

	room.notifyPeers('roomUpdate', {
		name: room.name,
		locked: room.locked,
		meetingsOnly: room.meetingsOnly,
		chatEnabled: room.chatEnabled,
		filesharingEnabled: room.filesharingEnabled,
		raiseHandEnabled: room.raiseHandEnabled,
		reactionsEnabled: room.reactionsEnabled,
		localRecordingEnabled: room.localRecordingEnabled,
		breakoutsEnabled: room.breakoutsEnabled,
		maxActiveVideos: room.maxActiveVideos,

		settings: room.settings
	});
};

export const addRoomOwner = (room: Room, roomOwner: ManagedRoomOwner): void => {
	room.owners.push(roomOwner);
	room.signedInPeers.changed();

	// Every session of the user in the room is recomputed.
	room.getPeersByManagedId(roomOwner.userId).forEach((peer) => updatePeerPermissions(room, peer));
};

export const removeRoomOwner = (room: Room, roomOwner: ManagedRoomOwner): void => {
	room.permissionsRevision++;

	room.owners = room.owners.filter((o) => o.id !== roomOwner.id);
	room.signedInPeers.changed();

	// Every session of the user in the room is recomputed.
	room.getPeersByManagedId(roomOwner.userId).forEach((peer) => updatePeerPermissions(room, peer));
};

export const addRoomUserRole = (room: Room, roomUserRole: ManagedUserRole): void => {
	room.userRoles.push(roomUserRole);

	// Every session of the user in the room is recomputed.
	room.getPeersByManagedId(roomUserRole.userId).forEach((peer) => updatePeerPermissions(room, peer));
};

export const removeRoomUserRole = (room: Room, roomUserRole: ManagedUserRole): void => {
	room.permissionsRevision++;

	room.userRoles = room.userRoles.filter((ur) => ur.id !== roomUserRole.id);

	// Every session of the user in the room is recomputed.
	room.getPeersByManagedId(roomUserRole.userId).forEach((peer) => updatePeerPermissions(room, peer));
};

export const addRoomGroupRole = (room: Room, roomGroupRole: ManagedGroupRole): void => {
	const first = room.groupRoles.length === 0;

	room.groupRoles.push(roomGroupRole);

	// Check if the peer is already in the room, if so, notify it
	const peers = room.getPeersByGroupId(roomGroupRole.groupId);

	peers.forEach((peer) => updatePeerPermissions(room, peer));

	// Groups are read only while the room has group roles, so the first one reads them for everyone in it.
	if (first) {
		for (const peer of [ ...room.peers.items, ...room.pendingPeers.items, ...room.lobbyPeers.items ])
			refreshPeerGroups(room, peer, false);
	}
};

export const removeRoomGroupRole = (room: Room, roomGroupRole: ManagedGroupRole): void => {
	room.permissionsRevision++;

	room.groupRoles = room.groupRoles.filter((gr) => gr.id !== roomGroupRole.id);

	// Check if the peer is already in the room, if so, notify it
	const peers = room.getPeersByGroupId(roomGroupRole.groupId);

	peers.forEach((peer) => updatePeerPermissions(room, peer));
};

export const removeGroup = (room: Room, group: ManagedGroup): void => {
	room.permissionsRevision++;

	const groupId = String(group.id);
	const hadRole = room.groupRoles.some((gr) => gr.groupId === groupId);

	room.groupRoles = room.groupRoles.filter((gr) => gr.groupId !== groupId);

	// Check if the peer is already in the room, if so, notify it
	for (const peer of room.getPeersByGroupId(groupId)) {
		peer.groupIds = peer.groupIds.filter((id) => id !== groupId);

		if (hadRole) updatePeerPermissions(room, peer);
	}
};

// The membership is kept also for a group without a role here: the room may give it one later.
export const addGroupUser = (room: Room, groupUser: ManagedGroupUser): void => {
	const hasRole = room.groupRoles.some((gr) => gr.groupId === groupUser.groupId);

	// Every session of the user in the room.
	for (const peer of room.getPeersByManagedId(groupUser.userId)) {
		if (!peer.groupIds.includes(groupUser.groupId)) peer.groupIds.push(groupUser.groupId);
		if (hasRole) updatePeerPermissions(room, peer);
	}
};

export const removeGroupUser = (room: Room, groupUser: ManagedGroupUser): void => {
	room.permissionsRevision++;

	const hasRole = room.groupRoles.some((gr) => gr.groupId === groupUser.groupId);

	// Every session of the user in the room.
	for (const peer of room.getPeersByManagedId(groupUser.userId)) {
		peer.groupIds = peer.groupIds.filter((id) => id !== groupUser.groupId);
		if (hasRole) updatePeerPermissions(room, peer);
	}
};

/**
 * A user was deleted. The database removes its owner and role rows with it, without an event
 * for each, so they are taken out of the live room here. Otherwise the user's token, which
 * stays valid until it expires, would still find them and give the rights back.
 */
export const removeUser = (room: Room, user: { id: number | string }): void => {
	const userId = String(user.id);
	const owners = room.owners.filter((o) => String(o.userId) !== userId);
	const userRoles = room.userRoles.filter((ur) => String(ur.userId) !== userId);

	if (owners.length === room.owners.length && userRoles.length === room.userRoles.length) return;

	room.permissionsRevision++;
	room.owners = owners;
	room.userRoles = userRoles;
	room.signedInPeers.changed();
};

export const removeRole = (room: Room, role: ManagedRole): void => {
	room.permissionsRevision++;

	room.userRoles.forEach((ur) => {
		if (ur.roleId === String(role.id))
			removeRoomUserRole(room, ur);
	});

	room.groupRoles.forEach((gr) => {
		if (gr.roleId === String(role.id))
			removeRoomGroupRole(room, gr);
	});

	const defaultRole = room.defaultRole as ManagedRole;

	if (defaultRole && String(defaultRole.id) === String(role.id)) applyDefaultRole(room, undefined);
};

const permissionNames = (role?: ManagedRole | RoomRole): Set<string> =>
	new Set((role?.permissions ?? []).map((p) => p.name));

/**
 * The room's default role changed: a permission was added to or removed from it, the room
 * or its tenant uses another one, or it was deleted. Every peer of the room, also those
 * admitted and those in the lobby, loses what the old default role gave and the new one does
 * not, and gets what the new one adds. What a peer was granted in the meeting stays, and so
 * does what its own roles give.
 */
export const applyDefaultRole = (room: Room, role: ManagedRole | RoomRole | undefined): void => {
	if (room.closed) return;

	const before = permissionNames(room.defaultRole);
	const after = permissionNames(role);
	const sameId = String((room.defaultRole as ManagedRole | undefined)?.id ?? '') === String((role as ManagedRole | undefined)?.id ?? '');

	if (sameId && before.size === after.size && [ ...before ].every((p) => after.has(p))) return;

	const lost = [ ...before ].filter((p) => !after.has(p));

	room.defaultRole = role;

	const peers = [ ...room.peers.items, ...room.pendingPeers.items, ...room.lobbyPeers.items ]
		.filter((p) => !p.headless);

	for (const peer of peers) {
		// The moderator of an unmanaged room has its rights for being moderator, as an owner has
		// in a managed one, not from the default role. A default role that itself gave
		// MODERATE_ROOM gave it to everyone: then nobody holds it for being moderator, and what
		// the role loses is taken from all.
		const moderator = !room.managedId && !before.has(Permission.MODERATE_ROOM) && peer.hasPermission(Permission.MODERATE_ROOM);

		if (lost.length > 0 && !moderator)
			peer.permissions = peer.permissions.filter((p) => !lost.includes(p));

		// Keeps the peer's permissions, as on a reconnect, and adds those of its roles.
		updatePeerPermissions(room, peer, room.lobbyPeers.items.includes(peer), true);
	}

	// Taking MODERATE_ROOM from the default role may have left an unmanaged room without one.
	ensureUnmanagedModerator(room);
};

// A managed room was patched. The event carries the room's own default role; without one, the
// tenant's applies, which is fetched once when the room switches to it.
export const updateRoomDefaultRole = async (
	room: Room,
	managedRoom: ManagedRoom,
	tenantDefaultRole: (tenantId: number) => Promise<ManagedRole | undefined>
): Promise<void> => {
	if (managedRoom.defaultRole) {
		room.defaultRoleFromTenant = false;

		return applyDefaultRole(room, managedRoom.defaultRole);
	}

	if (room.defaultRoleFromTenant) return;

	room.defaultRoleFromTenant = true;

	let role: ManagedRole | undefined;

	try {
		role = await tenantDefaultRole(room.tenantId);
	} catch (err) {
		// Not knowing the tenant's default role is not the same as it having none: the room keeps
		// the one it has, and the next patch asks again.
		logger.warn({ err, tenantId: room.tenantId }, 'updateRoomDefaultRole() tenant default role not known');
		room.defaultRoleFromTenant = false;

		return;
	}

	// Unless the room got its own default role again meanwhile.
	if (room.defaultRoleFromTenant) applyDefaultRole(room, role);
};

// The tenant's default role changed: the rooms of that tenant that use it get the new one.
export const applyTenantDefaultRole = (rooms: Room[], defaults: { tenantId?: number | string; defaultRole?: ManagedRole }): void => {
	for (const room of rooms) {
		if (room.defaultRoleFromTenant && String(room.tenantId) === String(defaults.tenantId))
			applyDefaultRole(room, defaults.defaultRole || undefined);
	}
};

// A permission was added to or removed from a role: the room's default role, if it is that one.
export const changeDefaultRolePermission = (room: Room, rolePermission: ManagedRolePermission, added: boolean): void => {
	const role = room.defaultRole as ManagedRole | undefined;

	if (!role || String(role.id) !== String(rolePermission.roleId)) return;

	const others = (role.permissions ?? []).filter((p) => p.name !== rolePermission.permission.name);
	const permissions = added ? [ ...others, rolePermission.permission ] : others;

	applyDefaultRole(room, { ...role, permissions } as ManagedRole);
};

export const addRolePermission = (room: Room, rolePermission: ManagedRolePermission): void => {
	room.userRoles.forEach((ur) => {
		if (ur.roleId === rolePermission.roleId) {
			ur.role.permissions.push(rolePermission.permission);

			room.getPeersByManagedId(ur.userId).forEach((peer) => updatePeerPermissions(room, peer));
		}
	});

	room.groupRoles.forEach((gr) => {
		if (gr.roleId === rolePermission.roleId) {
			gr.role.permissions.push(rolePermission.permission);

			const peers = room.getPeersByGroupId(gr.groupId);

			peers.forEach((peer) => updatePeerPermissions(room, peer));
		}
	});
};

export const removeRolePermission = (room: Room, rolePermission: ManagedRolePermission): void => {
	room.permissionsRevision++;

	room.userRoles.forEach((ur) => {
		if (ur.roleId === rolePermission.roleId) {
			ur.role.permissions = ur.role.permissions.filter((p) => p.id !== rolePermission.permission.id);

			room.getPeersByManagedId(ur.userId).forEach((peer) => updatePeerPermissions(room, peer));
		}
	});

	room.groupRoles.forEach((gr) => {
		if (gr.roleId === rolePermission.roleId) {
			gr.role.permissions = gr.role.permissions.filter((p) => p.id !== rolePermission.permission.id);

			const peers = room.getPeersByGroupId(gr.groupId);

			peers.forEach((peer) => updatePeerPermissions(room, peer));
		}
	});
};
