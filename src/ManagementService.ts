import { BotProvider, BotRecipient, BotVerdict, asBotProviders, asBotRecipients, asRecipientIds } from './common/botProfile';
import io, { Socket } from 'socket.io-client';
import { Application, FeathersService, feathers } from '@feathersjs/feathers';
import socketio from '@feathersjs/socketio-client';
import authentication from '@feathersjs/authentication-client';
import { Logger, skipIfClosed, timeoutPromise } from 'edumeet-common';
import { Peer } from './Peer';
import Room from './Room';
import {
	ManagedGroup,
	ManagedGroupRole,
	ManagedGroupUser,
	ManagedRole,
	ManagedRolePermission,
	ManagedRoom,
	ManagedRoomOwner,
	ManagedTenant,
	ManagedUser,
	ManagedUserRole
} from './common/types';
import MediaService from './MediaService';
import { AttendanceReport } from './Attendance';
import { Account, asAccounts } from './SignedInPeers';
import { getConfig } from './Config';
import {
	addGroupUser,
	addRolePermission,
	addRoomGroupRole,
	addRoomOwner,
	addRoomUserRole,
	applyTenantDefaultRole,
	changeDefaultRolePermission,
	closeIfReclassified,
	managedRoomCreated,
	managedRoomRemoved,
	removeGroup,
	removeGroupUser,
	removeRole,
	removeRolePermission,
	removeRoomGroupRole,
	removeRoomOwner,
	removeRoomUserRole,
	removeUser,
	sameTenant,
	updateRoom,
	updateRoomDefaultRole
} from './common/authorization';
import { safePromise } from './common/safePromise';
import { MeetingTokenLookup, asTokenWindow } from './common/meetingToken';
import { stringIds, withNormalizedData, withStringIds } from './common/managedIds';
import { roomBooleans } from './common/managedBooleans';

const config = getConfig();
const logger = new Logger('ManagementService');

const BOT_PROVIDERS_TIMEOUT_MS = 5_000;
const USER_GROUPS_TIMEOUT_MS = 5_000;
const ACCOUNTS_TIMEOUT_MS = 5_000;
const ATTENDANCE_REPORT_TIMEOUT_MS = 10_000;
// The management server pages at 50 at most.
const MANAGEMENT_PAGE = 50;

interface ManagementServiceOptions {
	managedRooms: Map<string, Room>;
	// Every room of this server, unmanaged ones too: a tenant's default role applies to those.
	rooms?: Map<string, Room>;
	managedPeers: Map<string, Set<Peer>>;
	mediaService: MediaService;
}

type FeathersErrorLike = {
	code?: number;
	className?: string;
	name?: string;
	message?: string;
};

function isNonRecoverableAuthError(err: unknown): boolean {
	const e = err as FeathersErrorLike | undefined;

	// Feathers authentication failures usually come as 401 / not-authenticated.
	if (e?.code === 401) return true;
	if (e?.className === 'not-authenticated') return true;
	if (e?.name === 'NotAuthenticated') return true;

	// Missing credentials / misconfiguration should fail fast.
	if (typeof e?.message === 'string' && e.message.includes('credentials not configured')) return true;

	return false;
}

export default class ManagementService {
	public closed = false;

	#managedRooms: Map<string, Room>;
	#rooms?: Map<string, Room>;
	#managedPeers: Map<string, Set<Peer>>;
	#mediaService: MediaService;

	public resolveReady!: () => void;
	// eslint-disable-next-line no-unused-vars
	public rejectReady!: (error: unknown) => void;

	public ready = safePromise(new Promise<void>((resolve, reject) => {
		this.resolveReady = resolve;
		this.rejectReady = reject;
	}));

	#client: Application;
	#socket: Socket;

	#authRefreshTimer: NodeJS.Timeout | null = null;
	#refreshAttempt = 0;
	#pendingAuth: Promise<void> | null = null;

	#tenantFQDNsService: FeathersService;
	#tenantsService: FeathersService;

	#defaultsService: FeathersService;
	#roomsService: FeathersService;
	#roomOwnersService: FeathersService;
	#roomUserRolesService: FeathersService;
	#roomGroupRolesService: FeathersService;

	#usersService: FeathersService;
	#groupsService: FeathersService;
	#groupUsersService: FeathersService;
	#userGroupReads = new Map<string, Promise<string[]>>();

	#rolesService: FeathersService;
	#rolePermissionsService: FeathersService;

	#meetingsService: FeathersService;
	#meetingActivityService: FeathersService;
	#attendanceReportsService: FeathersService;
	#botVerifyService: FeathersService;
	#botProvidersService: FeathersService;

	constructor({ managedRooms, rooms, managedPeers, mediaService }: ManagementServiceOptions) {
		logger.debug('constructor()');

		this.#managedRooms = managedRooms;
		this.#rooms = rooms;
		this.#managedPeers = managedPeers;
		this.#mediaService = mediaService;

		if (!config.managementService)
			logger.debug('Management service not configured');

		this.#socket = io(config.managementService?.host ?? '', {
			reconnection: true,
			reconnectionAttempts: Infinity,
			transports: [ 'websocket' ]
		});

		this.#client = feathers()
			.configure(socketio(this.#socket))
			.configure(authentication());

		this.#tenantFQDNsService = this.#client.service('tenantFQDNs');
		this.#tenantsService = this.#client.service('tenants');

		// Ids of rooms, owners, roles and groups in string form whatever the management server's
		// database (see managedIds.ts). Not for the bot services: their credentialId is a number.
		// Rooms also get their flags and settings as booleans (see managedBooleans.ts).
		this.#roomsService = withNormalizedData(this.#client.service('rooms'), (data) => roomBooleans(stringIds(data)));
		this.#roomOwnersService = withStringIds(this.#client.service('roomOwners'));
		this.#roomUserRolesService = withStringIds(this.#client.service('roomUserRoles'));
		this.#roomGroupRolesService = withStringIds(this.#client.service('roomGroupRoles'));
		this.#defaultsService = withStringIds(this.#client.service('defaults'));

		this.#usersService = withStringIds(this.#client.service('users'));
		this.#groupsService = withStringIds(this.#client.service('groups'));
		this.#groupUsersService = withStringIds(this.#client.service('groupUsers'));

		this.#rolesService = withStringIds(this.#client.service('roles'));
		this.#rolePermissionsService = withStringIds(this.#client.service('rolePermissions'));

		this.#meetingsService = this.#client.service('meetings');
		this.#meetingActivityService = this.#client.service('meeting-activity');
		this.#attendanceReportsService = this.#client.service('attendance-reports');
		this.#botVerifyService = this.#client.service('bot-verify');
		this.#botProvidersService = this.#client.service('bot-providers');

		this.setupSocketLifecycle();

		this.setupListeners();
	}

	@skipIfClosed
	public close() {
		logger.debug('close()');

		this.closed = true;

		if (this.#authRefreshTimer) {
			clearTimeout(this.#authRefreshTimer);
			this.#authRefreshTimer = null;
		}

		this.#client.logout().catch((err) => logger.warn({ err }, 'logout failed on close'));
		this.#socket.disconnect();
	}

	// The tenant's bot policy, credentials and address ranges all live in the
	// management server; a management server without the service (an older
	// version) refuses every bot rather than letting them in unchecked.
	@skipIfClosed
	public async verifyBot(data: { tenantId: number; botToken?: string; address: string }): Promise<BotVerdict> {
		logger.debug('verifyBot() [tenantId: %s, hasToken: %s]', data.tenantId, Boolean(data.botToken));

		try {
			const [ error ] = await this.ready;

			if (error) throw error;

			return await this.runAuthenticated(() => this.#botVerifyService.create(data)) as BotVerdict;
		} catch (err) {
			logger.error({ err }, 'verifyBot() management server unreachable, refused, or lacks the bot-verify service');

			return { allowed: false, reason: 'botsNotAllowed' };
		}
	}

	// A room without providers has no job API, so every failure here reads as none:
	// an older management server, one that is unreachable, or a tenant without any.
	public async getBotProviders(tenantId: number): Promise<BotProvider[]> {
		logger.debug('getBotProviders() [tenantId: %s]', tenantId);

		try {
			const [ error ] = await this.ready;

			if (error) throw error;

			// Every room of a tenant waits for this answer before it opens, so it is
			// given a few seconds and no more.
			const found = await Promise.race([
				this.runAuthenticated(() => this.#botProvidersService.find({ query: { tenantId } })) as Promise<unknown>,
				new Promise<never>((_, reject) => {
					setTimeout(() => reject(new Error('bot-providers did not answer in time')), BOT_PROVIDERS_TIMEOUT_MS).unref?.();
				})
			]);
			
			return asBotProviders(found);
		} catch (err) {
			// A management server from before bot providers simply has no such service.
			if ((err as { name?: string })?.name === 'NotFound') logger.debug('getBotProviders() the management server has no bot providers');
			else logger.warn({ err }, 'getBotProviders() no providers read, the room has no bot jobs');

			return [];
		}
	}

	// The addresses of the people a recording is for. The ids are the room server's
	// own (the owners of the room and the one who started the job), and are looked up
	// as they are: a super admin who owns a room belongs to no tenant.
	public async getBotRecipients(tenantId: number, userIds: string[]): Promise<BotRecipient[]> {
		const ids = asRecipientIds(userIds);

		if (ids.length === 0 || !tenantId) return [];

		const [ error ] = await this.ready;

		if (error) throw error;

		const recipients: BotRecipient[] = [];

		for (let start = 0; start < ids.length; start += MANAGEMENT_PAGE) {
			const page = ids.slice(start, start + MANAGEMENT_PAGE);
			// Bounded like the providers lookup: a job must not wait on a hung management server.
			const result = await Promise.race([
				this.runAuthenticated(() => this.#usersService.find({ query: { id: { $in: page }, $limit: page.length } })) as Promise<unknown>,
				new Promise<never>((_, reject) => {
					setTimeout(() => reject(new Error('users lookup did not answer in time')), BOT_PROVIDERS_TIMEOUT_MS).unref?.();
				})
			]);

			recipients.push(...asBotRecipients(result));
		}

		return recipients;
	}

	public async getAccounts(userIds: string[]): Promise<Map<string, Account>> {
		const ids = asRecipientIds(userIds);
		const accounts = new Map<string, Account>();
		const [ error ] = await this.ready;

		if (error) throw error;

		for (let start = 0; start < ids.length; start += MANAGEMENT_PAGE) {
			const page = ids.slice(start, start + MANAGEMENT_PAGE);
			const found = await timeoutPromise(
				this.runAuthenticated(() => this.#usersService.find({ query: { id: { $in: page }, $limit: page.length } })) as Promise<unknown>,
				ACCOUNTS_TIMEOUT_MS
			);

			asAccounts(found).forEach((account, userId) => accounts.set(userId, account));
		}

		return accounts;
	}

	// The groups the user is a member of. A room gives its group roles to their members.
	@skipIfClosed
	public async getUserGroupIds(userId: string): Promise<string[]> {
		logger.debug('getUserGroupIds() [userId: %s]', userId);

		if (!/^\d+$/.test(userId)) return [];

		const [ error ] = await this.ready;

		if (error) throw error;

		// One read per user at a time, shared by everyone who asks meanwhile.
		let reading = this.#userGroupReads.get(userId);

		if (!reading) {
			reading = timeoutPromise(this.readUserGroupIds(userId), USER_GROUPS_TIMEOUT_MS)
				.finally(() => this.#userGroupReads.delete(userId));
			this.#userGroupReads.set(userId, reading);
		}

		return reading;
	}

	private async readUserGroupIds(userId: string): Promise<string[]> {
		const groupIds: string[] = [];

		for (let skip = 0; ;) {
			const result = await this.runAuthenticated(
				() => this.#groupUsersService.find({ query: { userId: Number(userId), $sort: { id: 1 }, $limit: MANAGEMENT_PAGE, $skip: skip } })
			);
			const page: Array<{ groupId?: unknown }> = Array.isArray(result) ? result : result?.data ?? [];

			for (const { groupId } of page) {
				if (groupId !== undefined && groupId !== null) groupIds.push(String(groupId));
			}

			skip += page.length;

			if (Array.isArray(result) || page.length === 0 || skip >= Number(result?.total ?? 0)) return groupIds;
		}
	}

	@skipIfClosed
	public async lookupMeetingToken(roomId: number | string, meetingToken: string): Promise<MeetingTokenLookup> {
		logger.debug('lookupMeetingToken() [roomId: %s]', roomId);

		const [ error ] = await this.ready;

		if (error) throw error;

		const result = await this.runAuthenticated(
			() => this.#meetingsService.find({ query: { roomId: Number(roomId), meetingToken, $limit: 1 } })
		);
		const meeting = (Array.isArray(result) ? result : result?.data ?? [])[0];

		// A cancelled meeting admits nobody, like one that does not exist.
		if (!meeting || meeting.status === 'CANCELLED') return { found: false };

		return { found: true, window: asTokenWindow(meeting.tokenWindow) };
	}

	@skipIfClosed
	public async reportMeetingActivity(roomId: number | string, meetingToken: string): Promise<void> {
		logger.debug('reportMeetingActivity() [roomId: %s]', roomId);

		const [ error ] = await this.ready;

		if (error) throw error;

		try {
			await this.runAuthenticated(() => this.#meetingActivityService.create({ roomId: Number(roomId), meetingToken }));
		} catch (err) {
			if ((err as { name?: string })?.name !== 'NotFound') throw err;

			logger.debug('reportMeetingActivity() the management server takes no meeting activity');
		}
	}

	@skipIfClosed
	public async reportAttendance(roomId: number | string, report: AttendanceReport): Promise<boolean> {
		logger.debug('reportAttendance() [roomId: %s, people: %s]', roomId, report.people.length);

		const [ error ] = await this.ready;

		if (error) throw error;
		if (!this.#socket.connected) throw new Error('management server not connected');

		try {
			const { kept } = await timeoutPromise(
				this.runAuthenticated(() => this.#attendanceReportsService.create({ roomId: Number(roomId), ...report })),
				ATTENDANCE_REPORT_TIMEOUT_MS
			);

			return Boolean(kept);
		} catch (err) {
			if ((err as { name?: string })?.name !== 'NotFound') throw err;

			logger.debug('reportAttendance() the management server takes no attendance reports');

			return false;
		}
	}

	@skipIfClosed
	public async getRoom(name: string, tenantId: number): Promise<ManagedRoom | undefined> {
		logger.debug('getRoom() [name: %s, tenantid: %s]', name, tenantId);

		const [ error ] = await this.ready;

		if (error) throw error;

		// Room exist on mgmt
		const { total, data } = await this.runAuthenticated(
			() => this.#roomsService.find({ query: { name, tenantId } })
		);

		let room = undefined;

		if (total === 1) {
			logger.debug('getRoom() [name: %s] -> data: %o', name, data);
			room = data[0] as ManagedRoom;
		}

		let fdata = undefined;

		const fallback = await this.runAuthenticated(
			() => this.#defaultsService.find({ query: { name, tenantId } })
		);

		if (fallback.total === 1) {
			logger.debug('getRoom() [name: %s] -> fallback: %o', name, fallback);
			fdata = fallback.data[0];
		}

		if (fdata === undefined) {
			return room;
		}

		let maxFileSize = 100_000_000;

		if (fdata.maxFileSize !== null && fdata.maxFileSize !== undefined) {
			maxFileSize = Math.max(0, Number(fdata.maxFileSize)) * 1_000_000;
		} else if (config.defaultRoomSettings?.maxFileSize !== null &&
			config.defaultRoomSettings?.maxFileSize !== undefined) {
			maxFileSize = Math.max(0, Number(config.defaultRoomSettings.maxFileSize));
		}

		if (room !== undefined) {
			// FALLBACK from Default if not set by room owner
			room.defaultRoleFromTenant = !room.defaultRole && Boolean(fdata.defaultRole);
			room.defaultRoleId = room.defaultRoleId || fdata.defaultRoleId || '';
			// No role at all is undefined, as everywhere else: an empty list is not a role.
			room.defaultRole = room.defaultRole || fdata.defaultRole || undefined;
			room.logo = room.logo || fdata.logo || '';
			room.background = room.background || fdata.background || '';
			room.tracker = room.tracker || fdata.tracker || config.defaultRoomSettings?.tracker || '';
			room.maxFileSize = room.maxFileSize || maxFileSize;
			// E2EE: a tenant lock forces the tenant value over the per-room value (tenant mandates E2EE);
			// otherwise per-room value, else tenant default, else room-server config, else false.
			room.endToEndEncryption = fdata.endToEndEncryptionLock
				? Boolean(fdata.endToEndEncryption)
				: Boolean(room.endToEndEncryption ?? fdata.endToEndEncryption ?? config.defaultRoomSettings?.endToEndEncryption);
			room.attendanceDays = room.attendanceEnabled && Number(fdata.attendanceDays) >= 1 ? Number(fdata.attendanceDays) : undefined;
		} else {
			// FALLBACK
			// get roles with a virt adapter on mgmt side
			// TODO finish user and group roles
			const defaultRoom = {
				id: 0,
				name: '',
				description: '',
				createdAt: 0,
				updatedAt: 0,
				creatorId: 0,
				tenantId: tenantId,
				owners: [],
				groupRoles: [],
				userRoles: [],
				defaultRole: fdata.defaultRole || undefined,
				defaultRoleFromTenant: Boolean(fdata.defaultRole),
				maxActiveVideos: 12,
				disableUnmanaged: Boolean(fdata.disableUnmanaged),
				// If unmanaged rooms are disabled, force locked=true regardless of lockedUnmanaged setting
				locked: Boolean(fdata.disableUnmanaged) || Boolean(fdata.lockedUnmanaged),
				tracker: fdata.tracker || config.defaultRoomSettings?.tracker || '',
				maxFileSize: maxFileSize,
				breakoutsEnabled: Boolean(fdata.breakoutsEnabledUnmanaged),
				chatEnabled: Boolean(fdata.chatEnabledUnmanaged),
				reactionsEnabled: Boolean(fdata.reactionsEnabledUnmanaged),
				raiseHandEnabled: Boolean(fdata.raiseHandEnabledUnmanaged),
				filesharingEnabled: Boolean(fdata.filesharingEnabledUnmanaged),
				localRecordingEnabled: Boolean(fdata.localRecordingEnabledUnmanaged),
				// E2EE for unmanaged rooms: tenant default (lock forces it), else room-server config, else false
				endToEndEncryption: fdata.endToEndEncryptionLock
					? Boolean(fdata.endToEndEncryption)
					: Boolean(fdata.endToEndEncryption ?? config.defaultRoomSettings?.endToEndEncryption),
				maxMeetingMinutesUnmanaged: fdata.maxMeetingMinutesUnmanaged ?? undefined,
				logo: fdata.logo || '',
				background: fdata.background || ''
			};

			room = defaultRoom;
		}

		return room;
	}

	@skipIfClosed
	public async getTenantFromFqdn(clientHost: string): Promise<number> {
		logger.debug({ clientHost }, 'getTenantFromFqdn() - parmas');

		const [ error ] = await this.ready;

		if (error) throw error;

		if (!clientHost) return 0;

		const { total, data } = await this.runAuthenticated(
			() => this.#tenantFQDNsService.find({ query: { fqdn: clientHost.replace(/\.$/, ''), $limit: 1 } })
		);

		logger.debug({ total, data }, 'getTenantFromFqdn() - tenantFQDNsService.find');

		let tenantId = 0;

		if (total === 1 && data[0].tenantId) {
			tenantId = Number(data[0].tenantId);

			logger.debug({ tenantId }, 'getTenantFromFqdn() - got tenantId from management');
		} else {
			logger.debug('getTenantFromFqdn() - no tenantId from management');
		}

		logger.debug({ tenantId }, 'getTenantFromFqdn() - return');

		return tenantId;
	}

	@skipIfClosed
	public async getTenant(tenantId: number): Promise<ManagedTenant | undefined> {
		if (!tenantId) return undefined;

		const [ error ] = await this.ready;

		if (error) throw error;

		try {
			return await this.runAuthenticated(
				() => this.#tenantsService.get(tenantId)
			) as ManagedTenant;
		} catch (err) {
			logger.warn({ err, tenantId }, 'getTenant() failed');

			return undefined;
		}
	}

	@skipIfClosed
	private setupSocketLifecycle(): void {
		logger.debug('setupSocketLifecycle()');

		this.#socket.on('disconnect', (reason) => {
			logger.debug('Socket connection disconnected: %s', reason);

			if (this.closed) return;

			if (reason === 'io server disconnect') {
				this.#client.logout().catch((err) => logger.warn({ err }, 'ensureAuthenticated - io server disconnect.'));
				this.#socket.connect();
			}
		});

		this.#socket.on('connect', () => {
			logger.debug('Socket connected -> ensureAuthenticated()');
			// The first connect has no rooms to compare; every later one is a reconnect.
			this.ensureAuthenticated()
				.then(() => this.reconcileRooms())
				.catch((err) => logger.warn({ err }, 'ensureAuthenticated failed on connect.'));
		});

		this.#socket.io.on('reconnect', () => {
			logger.debug('Socket reconnected.');
			this.ensureAuthenticated()
				.catch((err) => logger.warn({ err }, 'ensureAuthenticated failed on reconnect.'));
		});

		this.#socket.io.on('reconnect_attempt', (attempt) => {
			logger.debug('Socket reconnect attempt: %s', attempt);
		});

		this.#socket.io.on('reconnect_error', (err) => {
			logger.debug({ err }, 'Socket reconnect error.');
		});
	}

	@skipIfClosed
	private scheduleTokenRefresh(payload?: { exp?: number; iat?: number }): void {
		if (this.#authRefreshTimer) {
			clearTimeout(this.#authRefreshTimer);
			this.#authRefreshTimer = null;
		}

		if (!payload?.exp) {
			// Token has no exp — we can't compute a refresh time. Don't auto-retry here:
			// either the server is misconfigured (retrying won't help) or it's intentionally
			// non-expiring (no refresh needed). 401 self-heal in runAuthenticated remains as a backstop.
			logger.warn('Token payload missing exp, refresh not scheduled');

			return;
		}

		this.#refreshAttempt = 0;

		const nowSec = Math.floor(Date.now() / 1000);
		const expSec = payload.exp;
		const iatSec = payload.iat ?? nowSec;

		const lifetimeSec = expSec - iatSec;
		const refreshAtSec = iatSec + Math.floor(lifetimeSec * 0.8);

		let delayMs = (refreshAtSec - nowSec) * 1000;

		if (delayMs <= 0)
			delayMs = 1000;

		this.#authRefreshTimer = setTimeout(() => this.runScheduledRefresh(), delayMs);
	}

	@skipIfClosed
	private scheduleRefreshRetry(): void {
		if (this.#authRefreshTimer) {
			clearTimeout(this.#authRefreshTimer);
			this.#authRefreshTimer = null;
		}

		this.#refreshAttempt += 1;

		// First retry is quick — most refresh failures are sub-second blips (socket
		// in mid-reconnect, mgmt restart finishing, transient 5xx) and a 1s retry
		// will land before anyone notices. After that we back off so a real outage
		// doesn't get hammered.
		const backoffSchedule = [ 1_000, 1_000, 1_500, 2_000, 2_500, 3_000, 5_000, 15_000, 30_000, 120_000, 300_000, 600_000 ];
		const idx = Math.min(this.#refreshAttempt - 1, backoffSchedule.length - 1);
		const backoffMs = backoffSchedule[idx];

		logger.warn(
			{ attempt: this.#refreshAttempt, backoffMs },
			'Scheduling token refresh retry'
		);

		this.#authRefreshTimer = setTimeout(() => this.runScheduledRefresh(), backoffMs);
	}

	@skipIfClosed
	private async runScheduledRefresh(): Promise<void> {
		try {
			await this.authenticateLocalDedup();
			// Success path: authenticateLocal -> scheduleTokenRefresh resets #refreshAttempt
			// and re-arms the timer at 80% of the new token's lifetime.
		} catch (err) {
			logger.warn(
				{ err, attempt: this.#refreshAttempt },
				'Token refresh authenticateLocal() failed, will retry with backoff'
			);
			this.scheduleRefreshRetry();
		}
	}

	private authenticateLocalDedup(): Promise<void> {
		if (this.#pendingAuth) return this.#pendingAuth;

		this.#pendingAuth = this.authenticateLocal().finally(() => {
			this.#pendingAuth = null;
		});

		return this.#pendingAuth;
	}

	// Run a mgmt service call; on 401/NotAuthenticated, re-auth once and retry.
	// This is the backstop for the case where the cached token expired between refreshes
	// (e.g. refresh chain broke earlier and recovered too late, or the server invalidated
	// the connection's auth at exp before our refresh landed).
	private async runAuthenticated<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (err) {
			if (!isNonRecoverableAuthError(err)) throw err;
			if (this.closed) throw err;

			logger.warn(
				{ err },
				'Management service call got 401; re-authenticating and retrying once'
			);

			try {
				await this.authenticateLocalDedup();
			} catch (authErr) {
				logger.warn(
					{ err: authErr },
					'Re-authentication after 401 failed; rethrowing original error'
				);
				throw err;
			}

			return fn();
		}
	}

	@skipIfClosed
	private async ensureAuthenticated(): Promise<void> {
		logger.debug('ensureAuthenticated()');

		try {
			const authResult = await this.#client.reAuthenticate(true);

			logger.debug('ensureAuthenticated() - reAuthenticate(true) OK');

			const payload = authResult?.authentication?.payload as
				| { exp?: number; iat?: number }
				| undefined;

			this.scheduleTokenRefresh(payload);

			this.resolveReady();

			return;
		} catch (err) {
			logger.debug({ err }, 'reAuthenticate(true) failed, falling back to local auth');
		}

		try {
			await this.authenticateLocal();
			logger.debug('ensureAuthenticated() - authenticateLocal OK');
			this.resolveReady();
		} catch (err) {
			// Reject only on failures that will not heal by reconnecting/retrying.
			if (isNonRecoverableAuthError(err)) {
				this.rejectReady(err);
			}

			throw err;
		}
	}

	@skipIfClosed
	private async authenticateLocal(): Promise<void> {
		logger.debug('authenticateLocal()');

		if (!process.env.MANAGEMENT_USERNAME || !process.env.MANAGEMENT_PASSWORD)
			throw new Error('Management service credentials not configured');

		const authResult = await this.#client.authenticate({
			strategy: 'local',
			email: process.env.MANAGEMENT_USERNAME,
			password: process.env.MANAGEMENT_PASSWORD
		});

		logger.debug('authenticateLocal() - OK');

		const payload = authResult?.authentication?.payload as
			| { exp?: number; iat?: number }
			| undefined;

		this.scheduleTokenRefresh(payload);
	}

	@skipIfClosed
	private setupListeners() {
		logger.debug('setupListeners()');

		// Room related services
		this.registerRoomsServiceListeners();
		this.registerRoomOwnersServiceListeners();
		this.registerRoomUserRolesServiceListeners();
		this.registerRoomGroupRolesServiceListeners();
		this.registerMeetingsServiceListeners();

		// User related services
		this.registerUsersServiceListeners();
		this.registerGroupsServiceListeners();
		this.registerGroupUsersServiceListeners();

		// Role related services
		this.registerDefaultsServiceListeners();
		this.registerRolesServiceListeners();
		this.registerRolePermissionsServiceListeners();
	}

	@skipIfClosed
	private registerRoomsServiceListeners(): void {
		this.#roomsService
			.on('created', (managedRoom: ManagedRoom) => {
				logger.debug('roomsService "created" event [roomId: %s]', managedRoom.id);

				if (this.#rooms) managedRoomCreated(this.#rooms, managedRoom);
			})
			.on('removed', (managedRoom: ManagedRoom) => {
				logger.debug('roomsService "removed" event [roomId: %s]', managedRoom.id);

				managedRoomRemoved(this.#managedRooms, managedRoom);
			})
			.on('patched', (managedRoom: ManagedRoom) => {
				logger.debug('roomsService "patched" event [roomId: %s]', managedRoom.id);

				const room = this.#managedRooms.get(String(managedRoom.id));

				if (!room || !sameTenant(room, managedRoom)) return;

				updateRoom(room, managedRoom);
				void updateRoomDefaultRole(room, managedRoom, (tenantId) => this.getTenantDefaultRole(tenantId));
			});
	}

	// A room bound to a meeting compares tokens in memory, so it has to be told when that
	// meeting is deleted or cancelled.
	@skipIfClosed
	private registerMeetingsServiceListeners(): void {
		const release = (meeting: { id?: number; roomId?: number | string; meetingToken?: string }) => {
			this.#managedRooms.get(String(meeting.roomId))?.releaseMeeting(meeting.meetingToken);
		};

		this.#meetingsService
			.on('removed', (meeting: { id?: number; roomId?: number | string; meetingToken?: string }) => {
				logger.debug('meetingsService "removed" event [meetingId: %s]', meeting.id);

				release(meeting);
			})
			.on('patched', (meeting: { id?: number; roomId?: number | string; meetingToken?: string; status?: string }) => {
				if (meeting.status !== 'CANCELLED') return;

				logger.debug('meetingsService "patched" event, cancelled [meetingId: %s]', meeting.id);

				release(meeting);
			});
	}

	// Events sent while this server was not connected to the management server are not sent
	// again, so a room created or deleted meanwhile would go unnoticed. After a reconnect
	// every live room is compared with the management server once, one after the other.
	#reconciling = false;

	private async reconcileRooms(): Promise<void> {
		if (this.#reconciling) return;

		this.#reconciling = true;

		try {
			for (const room of this.allRooms) {
				if (this.closed) return;
				// A room that is still being set up reads the management server itself.
				if (room.closed || !room.initialized || !(room.tenantId > 0)) continue;

				try {
					const { total, data } = await this.runAuthenticated(
						() => this.#roomsService.find({ query: { name: room.id, tenantId: room.tenantId } })
					);

					if (closeIfReclassified(room, total === 1 ? String(data[0].id) : undefined))
						logger.warn('reconcileRooms() closed a room that changed while disconnected [roomId: %s, tenantId: %s]', room.id, room.tenantId);
				} catch (err) {
					// No answer is no reason to close a meeting.
					logger.warn({ err }, 'reconcileRooms() could not check a room [roomId: %s]', room.id);
				}
			}
		} finally {
			this.#reconciling = false;
		}
	}

	// Every room of this server, managed or not.
	private get allRooms(): Room[] {
		return [ ...(this.#rooms ?? this.#managedRooms).values() ];
	}

	@skipIfClosed
	private async getTenantDefaultRole(tenantId: number): Promise<ManagedRole | undefined> {
		const { data } = await this.runAuthenticated(
			() => this.#defaultsService.find({ query: { tenantId, $limit: 1 } })
		);

		return data?.[0]?.defaultRole || undefined;
	}

	@skipIfClosed
	private registerDefaultsServiceListeners(): void {
		const apply = (defaults: { tenantId?: number | string; defaultRole?: ManagedRole }) => {
			logger.debug('defaultsService event [tenantId: %s]', defaults.tenantId);

			applyTenantDefaultRole(this.allRooms, defaults);
		};

		this.#defaultsService
			.on('created', apply)
			.on('patched', apply)
			.on('updated', apply);
	}

	@skipIfClosed
	private registerRoomOwnersServiceListeners(): void {
		this.#roomOwnersService
			.on('created', (roomOwner: ManagedRoomOwner) => {
				logger.debug('roomOwnersService "created" event [roomId: %s]', roomOwner.id);

				const room = this.#managedRooms.get(roomOwner.roomId);

				if (room) addRoomOwner(room, roomOwner);
			})
			.on('removed', (roomOwner: ManagedRoomOwner) => {
				logger.debug('roomOwnersService "removed" event [roomId: %s]', roomOwner.id);

				const room = this.#managedRooms.get(roomOwner.roomId);

				if (room) removeRoomOwner(room, roomOwner);
			});
	}

	@skipIfClosed
	private registerRoomUserRolesServiceListeners(): void {
		this.#roomUserRolesService
			.on('created', (roomUserRole: ManagedUserRole) => {
				logger.debug('roomUserRolesService "created" event [roomId: %s]', roomUserRole.id);

				const room = this.#managedRooms.get(roomUserRole.roomId);

				if (room) addRoomUserRole(room, roomUserRole);
			})
			.on('removed', (roomUserRole: ManagedUserRole) => {
				logger.debug('roomUserRolesService "removed" event [roomId: %s]', roomUserRole.id);

				const room = this.#managedRooms.get(roomUserRole.roomId);

				if (room) removeRoomUserRole(room, roomUserRole);
			});
	}

	@skipIfClosed
	private registerRoomGroupRolesServiceListeners(): void {
		this.#roomGroupRolesService
			.on('created', (roomGroupRole: ManagedGroupRole) => {
				logger.debug('roomGroupRolesService "created" event [roomId: %s]', roomGroupRole.id);

				const room = this.#managedRooms.get(roomGroupRole.roomId);

				if (room) addRoomGroupRole(room, roomGroupRole);
			})
			.on('removed', (roomGroupRole: ManagedGroupRole) => {
				logger.debug('roomGroupRolesService "removed" event [roomId: %s]', roomGroupRole.id);

				const room = this.#managedRooms.get(roomGroupRole.roomId);

				if (room) removeRoomGroupRole(room, roomGroupRole);
			});
	}

	@skipIfClosed
	private registerUsersServiceListeners(): void {
		this.#usersService
			.on('removed', (user: ManagedUser) => {
				logger.debug('usersService "removed" event [userId: %s]', user.id);

				const key = String(user.id);
				const set = this.#managedPeers.get(key);

				this.#managedRooms.forEach((r) => removeUser(r, user));

				if (set) {
					// A copy: closing a peer takes it out of the set. Not admitted any more,
					// so its rights are not kept for a reconnect (see ServerManager).
					for (const peer of [ ...set ]) {
						peer.admitted = false;
						peer.close();
					}
				}
			});
	}

	@skipIfClosed
	private registerGroupsServiceListeners(): void {
		this.#groupsService
			.on('removed', (group: ManagedGroup) => {
				logger.debug('groupsService "removed" event [groupId: %s]', group.id);

				this.#managedRooms.forEach((r) => removeGroup(r, group));
			});
	}

	@skipIfClosed
	private registerGroupUsersServiceListeners(): void {
		this.#groupUsersService
			.on('created', (groupUser: ManagedGroupUser) => {
				logger.debug('groupUsersService "created" event [groupId: %s]', groupUser.id);

				this.#managedRooms.forEach((r) => addGroupUser(r, groupUser));
			})
			.on('removed', (groupUser: ManagedGroupUser) => {
				logger.debug('groupUsersService "removed" event [groupId: %s]', groupUser.id);

				this.#managedRooms.forEach((r) => removeGroupUser(r, groupUser));
			});
	}

	@skipIfClosed
	private registerRolesServiceListeners(): void {
		this.#rolesService
			.on('removed', (role: ManagedRole) => {
				logger.debug('rolesService "removed" event [roleId: %s]', role.id);

				this.allRooms.forEach((r) => removeRole(r, role));
			});
	}

	@skipIfClosed
	private registerRolePermissionsServiceListeners(): void {
		this.#rolePermissionsService
			.on('created', (rolePermission: ManagedRolePermission) => {
				logger.debug('rolePermissionsService "created" event [roleId: %s]', rolePermission.id);

				this.#managedRooms.forEach((r) => addRolePermission(r, rolePermission));
				this.allRooms.forEach((r) => changeDefaultRolePermission(r, rolePermission, true));
			})
			.on('removed', (rolePermission: ManagedRolePermission) => {
				logger.debug('rolePermissionsService "removed" event [roleId: %s]', rolePermission.id);

				this.#managedRooms.forEach((r) => removeRolePermission(r, rolePermission));
				this.allRooms.forEach((r) => changeDefaultRolePermission(r, rolePermission, false));
			});
	}
}
