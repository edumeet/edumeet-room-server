import 'jest';
import Room from '../../../src/Room';
import { Peer } from '../../../src/Peer';
import MediaService from '../../../src/MediaService';
import {
	addGroupUser,
	addRolePermission,
	allPermissions,
	Permission,
	removeGroup,
	removeGroupUser,
	removeRole,
	removeRolePermission,
	removeRoomOwner,
	removeRoomUserRole,
	removeUser,
	isSameId,
	updatePeerPermissions,
} from '../../../src/common/authorization';
import { ManagedGroup, ManagedGroupRole, ManagedGroupUser, ManagedRole, ManagedRolePermission, ManagedRoomOwner, ManagedUserRole } from '../../../src/common/types';

// The management server returns ids as text on PostgreSQL and as numbers on MySQL/MariaDB; the
// token's sub, the peer's managedId, is always text. Every case runs with both.
const opened: Array<Room | Peer> = [];

afterEach(() => {
	for (const item of opened.splice(0)) if (!item.closed) item.close();
});

type Ids = 'text' | 'numbers';

const fixture = (ids: Ids) => {
	const id = (n: number) => (ids === 'text' ? String(n) : n) as unknown as string;
	const role = { id: id(3), name: 'moderator', permissions: [ { id: id(1), name: Permission.MODERATE_ROOM }, { id: id(2), name: Permission.SEND_CHAT } ] } as unknown as ManagedRole;
	const room = new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });

	room.managedId = '5';
	room.owners = [ { id: id(1), roomId: id(5), userId: id(7) } as unknown as ManagedRoomOwner ];
	room.userRoles = [ { id: id(2), roomId: id(5), userId: id(8), roleId: id(3), role: { ...role, permissions: [ ...role.permissions ] } } as unknown as ManagedUserRole ];
	room.groupRoles = [ { id: id(4), roomId: id(5), groupId: id(9), roleId: id(3), role: { ...role, permissions: [ ...role.permissions ] } } as unknown as ManagedGroupRole ];
	opened.push(room);

	const peer = (managedId: string) => {
		const p = new Peer({ id: `p-${managedId}-${opened.length}`, managedId, sessionId: 's', reconnectKey: 'k' });

		jest.spyOn(p, 'notify').mockImplementation(() => undefined);
		opened.push(p);
		room.joinPeer(p);
		updatePeerPermissions(room, p);

		return p;
	};

	return { id, room, owner: peer('7'), member: peer('8'), grouped: peer('10'), guest: peer('11') };
};

describe.each([ 'text', 'numbers' ] as Ids[])('ids from the management server as %s', (ids) => {
	test('the room owner gets every permission, the per-user role its permissions, a guest none of either', () => {
		const { owner, member, guest } = fixture(ids);

		expect(owner.permissions.sort()).toEqual([ ...allPermissions ].sort());
		expect(member.permissions.sort()).toEqual([ Permission.MODERATE_ROOM, Permission.SEND_CHAT ].sort());
		expect(guest.permissions).toEqual([]);
	});

	test('a user added to a group with a room role gets it, and loses it when taken out again', () => {
		const { id, room, grouped } = fixture(ids);
		const groupUser = { id: id(6), groupId: id(9), userId: id(10) } as unknown as ManagedGroupUser;

		addGroupUser(room, groupUser);
		expect(grouped.permissions).toContain(Permission.MODERATE_ROOM);
		removeGroupUser(room, groupUser);
		expect(grouped.permissions).not.toContain(Permission.MODERATE_ROOM);
	});

	test('removing the owner row takes the owner rights away', () => {
		const { id, room, owner } = fixture(ids);

		removeRoomOwner(room, { id: id(1), roomId: id(5), userId: id(7) } as unknown as ManagedRoomOwner);
		expect(room.owners).toEqual([]);
		expect(owner.permissions).toEqual([]);
	});

	test('removing the user role takes its permissions away', () => {
		const { id, room, member } = fixture(ids);

		removeRoomUserRole(room, { id: id(2), roomId: id(5), userId: id(8), roleId: id(3) } as unknown as ManagedUserRole);
		expect(room.userRoles).toEqual([]);
		expect(member.permissions).toEqual([]);
	});

	test('deleting the role removes it from the user and the group, and nothing of it stays', () => {
		const { id, room, member, grouped } = fixture(ids);

		addGroupUser(room, { id: id(6), groupId: id(9), userId: id(10) } as unknown as ManagedGroupUser);
		removeRole(room, { id: id(3) } as unknown as ManagedRole);
		expect(room.userRoles).toEqual([]);
		expect(room.groupRoles).toEqual([]);
		expect(member.permissions).toEqual([]);
		expect(grouped.permissions).toEqual([]);
	});

	test('deleting the group removes its room role and the group from its members', () => {
		const { id, room, grouped } = fixture(ids);

		addGroupUser(room, { id: id(6), groupId: id(9), userId: id(10) } as unknown as ManagedGroupUser);
		removeGroup(room, { id: id(9), name: 'g', description: '' } as unknown as ManagedGroup);
		expect(room.groupRoles).toEqual([]);
		expect(grouped.groupIds).toEqual([]);
		expect(grouped.permissions).toEqual([]);
	});

	test('deleting a user removes its owner and role rows', () => {
		const { id, room } = fixture(ids);

		removeUser(room, { id: id(7) as unknown as number });
		removeUser(room, { id: id(8) as unknown as number });
		expect(room.owners).toEqual([]);
		expect(room.userRoles).toEqual([]);
	});

	test('a permission added to and removed from the role reaches its user', () => {
		const { id, room, member } = fixture(ids);
		const rolePermission = { id: id(12), roleId: id(3), permissionId: id(13), permission: { id: id(13), name: Permission.SHARE_FILE } } as unknown as ManagedRolePermission;

		addRolePermission(room, rolePermission);
		expect(member.permissions).toContain(Permission.SHARE_FILE);
		removeRolePermission(room, rolePermission);
		expect(member.permissions).not.toContain(Permission.SHARE_FILE);
	});
});

describe('isSameId()', () => {
	test('compares text and numbers by value', () => {
		expect(isSameId(7, '7')).toBe(true);
		expect(isSameId('7', 7)).toBe(true);
		expect(isSameId(7, '8')).toBe(false);
	});

	test('a missing id matches nothing, not even another missing one', () => {
		expect(isSameId(undefined, undefined)).toBe(false);
		expect(isSameId(null, 'null')).toBe(false);
		expect(isSameId(undefined, 'undefined')).toBe(false);
	});
});
