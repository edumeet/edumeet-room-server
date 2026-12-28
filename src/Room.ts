import { EventEmitter } from 'events';
import MediaService from './MediaService';
import Attendance, { SendAttendanceReport } from './Attendance';
import SignedInPeers, { LoadAccounts } from './SignedInPeers';
import { createMediaMiddleware } from './middlewares/mediaMiddleware';
import { Peer, PeerContext } from './Peer';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { createPeerMiddleware } from './middlewares/peerMiddleware';
import { createChatMiddleware } from './middlewares/chatMiddleware';
import { createPrivateChatMiddleware } from './middlewares/privateChatMiddleware';
import { createMlsMiddleware } from './middlewares/mlsMiddleware';
import { createCountdownTimerMiddleware } from './middlewares/countdownTimerMiddleware';
import { createLockMiddleware } from './middlewares/lockMiddleware';
import { createFileMiddleware } from './middlewares/fileMiddleware';
import { createLobbyPeerMiddleware } from './middlewares/lobbyPeerMiddleware';
import { createLobbyMiddleware } from './middlewares/lobbyMiddleware';
import { createModeratorMiddleware } from './middlewares/moderatorMiddleware';
import { createJoinMiddleware } from './middlewares/joinMiddleware';
import { createInitialMediaMiddleware } from './middlewares/initialMediaMiddleware';
import { CanvasObject, ChatMessage, FileMessage, ManagedGroupRole, ManagedRole, ManagedRoomOwner, ManagedUserRole, RoomRole, RoomSettings } from './common/types';
import { createBreakoutMiddleware } from './middlewares/breakoutMiddleware';
import { createDrawingMiddleware } from './middlewares/drawingMiddleware';
import { roomStateSent } from './common/suspiciousClients';

import { List, Logger, Middleware, skipIfClosed } from 'edumeet-common';
import { botProfile, BotProvider, BotRecipient, RoomMiddlewareName } from './common/botProfile';
import { createBotJobsMiddleware } from './middlewares/botJobsMiddleware';
import { MediaNode } from './media/MediaNode';
import { countryToRegions } from './common/regions';
import BreakoutRoom from './BreakoutRoom';
import BotJobs, { MAX_ACTIVE_BOT_JOBS } from './BotJobs';
import { Permission, ensureUnmanagedModerator, isAllowed, loadPeerGroups, lobbyPermissions, updatePeerPermissions } from './common/authorization';
import { MeetingTokenLookup, MeetingTokenRefusal, admitMeetingToken, releaseMeetingToken } from './common/meetingToken';
import { safePromise } from './common/safePromise';
import { IceServer, getCredentials, getIceServers } from './common/turnCredentials';
import { Router } from './media/Router';
import { RtpCapabilities } from 'mediasoup/types';

const logger = new Logger('Room');

const ROUTER_RETRY_INTERVAL = 10_000;

// The meeting token stays valid for an hour after the last report, so a report every five
// minutes keeps it valid while the room is in use; the room reports once more when it empties.
export const MEETING_ACTIVITY_INTERVAL = 5 * 60_000;

const MAX_MEETING_MINUTES = 1440;

interface RouterAssignment {
	retry?: ReturnType<typeof setTimeout>;
	running?: Promise<void>;
}

interface RoomOptions {
	id: string;
	tenantId: number;
	tenantFqdn?: string;
	name?: string;
	mediaService: MediaService;
}

interface Drawing {
	isEnabled: boolean;
	bgColor: string;
	canvasState: CanvasObject[];
}

export class RoomClosedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RoomClosedError';
	}
}

interface CountdownTimer {
	isEnabled: boolean;
	isStarted: boolean;
	initialTime: string;
	remainingTime: string;
}

// The shape of RtpCapabilities as consuming reads it: codecs and header extensions are lists
// of objects, a codec has a kind and a mime type. mediasoup checks the rest.
const isRtpCapabilities = (value: unknown): value is RtpCapabilities => {
	if (!value || typeof value !== 'object') return false;

	const { codecs, headerExtensions } = value as { codecs?: unknown, headerExtensions?: unknown };
	const objects = (list: unknown) => Array.isArray(list) && list.every((item) => item !== null && typeof item === 'object');

	if (codecs !== undefined && (!objects(codecs) || !(codecs as Array<Record<string, unknown>>).every(
		(codec) => typeof codec.kind === 'string' && typeof codec.mimeType === 'string'))) return false;
	if (headerExtensions !== undefined && !objects(headerExtensions)) return false;

	return true;
};

export default class Room extends EventEmitter {
	public sessionId = randomUUID();
	public closed = false;
	public id: string;
	public readonly creationTimestamp = Date.now();

	public tenantId: number;
	public tenantFqdn?: string; // the host the room's first participant joined on
	public allowedMediaNodeRegions?: string[]; // Possibly updated by the management service; undefined = no restriction
	public botProviders: BotProvider[] = []; // Read from the management service when the room is created
	public locale?: string; // The tenant's language for the mail sent about this room, read with the tenant
	public maxBotJobs = MAX_ACTIVE_BOT_JOBS; // The server's, or the tenant's when lower, read with the tenant
	// eslint-disable-next-line no-unused-vars
	public resolveBotRecipients?: (userIds: string[]) => Promise<BotRecipient[]>;
	public readonly botJobs = new BotJobs(this);

	public managedId?: string; // Possibly updated by the management service
	public name?: string; // Possibly updated by the management service
	public description?: string; // Possibly updated by the management service
	public owners: ManagedRoomOwner[] = []; // Possibly updated by the management service
	public userRoles: ManagedUserRole[] = []; // Possibly updated by the management service
	public groupRoles: ManagedGroupRole[] = []; // Possibly updated by the management service
	#defaultRole?: ManagedRole | RoomRole; // Possibly updated by the management service

	public get defaultRole(): ManagedRole | RoomRole | undefined {
		return this.#defaultRole;
	}

	// A default role that loses a permission is a revocation for everyone in the room, so
	// permissions cached for a slow reconnect are not restored from before it.
	public set defaultRole(role: ManagedRole | RoomRole | undefined) {
		const names = (r?: ManagedRole | RoomRole) => new Set((r?.permissions ?? []).map((p) => p.name));
		const kept = names(role);

		if ([ ...names(this.#defaultRole) ].some((name) => !kept.has(name))) this.permissionsRevision++;

		this.#defaultRole = role;
	}
	public disableUnmanaged = false; // Possibly updated by the management service
	#locked = true; // Possibly updated by the management service

	public get locked(): boolean {
		return this.#locked;
	}

	// Locking, by a moderator or the management service, sends peers admitted but not yet
	// joined back to the lobby (see parkPendingPeersOnLock).
	public set locked(locked: boolean) {
		const wasLocked = this.#locked;

		this.#locked = locked;

		if (locked && !wasLocked) this.parkPendingPeersOnLock();
	}
	public meetingsOnly = false; // Possibly updated by the management service
	public activeMeetingToken?: string;
	// eslint-disable-next-line no-unused-vars
	public validateMeetingToken?: (token: string) => Promise<MeetingTokenLookup>;
	// eslint-disable-next-line no-unused-vars
	public reportMeetingActivity?: (token: string) => Promise<unknown> | undefined;
	// eslint-disable-next-line no-unused-vars
	public loadGroupIds?: (userId: string) => Promise<string[]> | undefined;
	#meetingActivityTimer?: ReturnType<typeof setInterval>;
	public attendanceDays?: number;
	public reportAttendance?: SendAttendanceReport;
	#attendance?: Attendance;
	public showsUserDetails = false;
	public loadAccounts?: LoadAccounts;
	public readonly signedInPeers = new SignedInPeers(this);
	public timeLimitMinutes?: number;
	public timeLimitEndsAt?: number;
	#timeLimitTimer?: ReturnType<typeof setTimeout>;
	public tracker?: string; // Torrent tracker
	public maxFileSize = 100_000_000; // Torrent tracker
	public promoteOnHostJoin = false; // Possibly updated by the management service

	public maxActiveVideos = 12; // Possibly updated by the management service
	public breakoutsEnabled = true; // Possibly updated by the management service
	public chatEnabled = true; // Possibly updated by the management service
	public filesharingEnabled = true; // Possibly updated by the management service
	public countdownTimerEnabled = true; // Possibly updated by the management service
	public raiseHandEnabled = true; // Possibly updated by the management service
	public reactionsEnabled = true; // Possibly updated by the management service
	public localRecordingEnabled = true; // Possibly updated by the management service
	public endToEndEncryption = false; // Possibly updated by the management service
	public drawingEnabled = true; // Possibly updated by the management service

	public settings: RoomSettings = {};

	// Set once the room has been set up from the management server: from then on managedId
	// says whether it was opened as a managed room.
	public initialized = false;
	public resolveRoomReady!: () => void;
	// eslint-disable-next-line no-unused-vars
	public rejectRoomReady!: (error: Error) => void;
	public roomReady = safePromise(new Promise<void>((resolve, reject) => {
		this.resolveRoomReady = () => {
			logger.debug('roomReady() "resolved" [id: %s, took: %d]', this.id, Date.now() - this.creationTimestamp);

			this.initialized = true;
			resolve();
		};

		this.rejectRoomReady = (error: Error) => {
			logger.error({ err: error }, 'roomReady() "rejected" [id: %s]', this.id);

			reject(error);
		};
	}));

	public mediaService: MediaService;
	public mediaNodes = List<MediaNode>();
	public routers = List<Router>();
	public breakoutRooms = new Map<string, BreakoutRoom>();
	public waitingPeers = List<Peer>();
	public pendingPeers = List<Peer>();
	public peers = List<Peer>();
	public lobbyPeers = List<Peer>();
	// Counts revocations of owners, roles, groups and role permissions. Permissions cached for
	// a slow reconnect are restored only if no right was revoked since (see ServerManager).
	public permissionsRevision = 0;
	// The default role is the tenant's (management defaults), not one the room sets itself, so a
	// change of the tenant default applies to it.
	public defaultRoleFromTenant = false;
	private initialRouterAssignment?: Promise<void>;

	public chatHistory: ChatMessage[] = [];
	public fileHistory: FileMessage[] = [];

	public drawing = {
		isEnabled: false,
		bgColor: 'white',
		canvasState: [],
	} as Drawing;
	
	public _countdownTimerRef: ReturnType<typeof setTimeout> | null = null;
	public countdownTimer = {
		isEnabled: true,
		isStarted: false,
		remainingTime: '00:00:00',
		initialTime: '00:00:00'
	} as CountdownTimer;

	#lobbyPeerMiddleware: Middleware<PeerContext>;
	#initialMediaMiddleware: Middleware<PeerContext>;
	#joinMiddleware: Middleware<PeerContext>;

	#peerMiddleware: Middleware<PeerContext>;
	#moderatorMiddleware: Middleware<PeerContext>;
	#mediaMiddleware: Middleware<PeerContext>;
	#lockMiddleware: Middleware<PeerContext>;
	#lobbyMiddleware: Middleware<PeerContext>;
	#breakoutMiddleware: Middleware<PeerContext>;
	#chatMiddleware: Middleware<PeerContext>;
	#privateChatMiddleware: Middleware<PeerContext>;
	#mlsMiddleware: Middleware<PeerContext>;
	#fileMiddleware: Middleware<PeerContext>;
	#countdownTimerMiddleware: Middleware<PeerContext>;
	#drawingMiddleware: Middleware<PeerContext>;
	#botJobsMiddleware: Middleware<PeerContext>;

	#allMiddlewares: Middleware<PeerContext>[] = [];
	#middlewaresByName: Record<RoomMiddlewareName, Middleware<PeerContext>>;

	constructor({ id, tenantId, tenantFqdn, name, mediaService }: RoomOptions) {
		logger.debug('constructor() [id: %s, tenantId: %s]', id, tenantId);

		super();

		this.id = id;
		this.tenantId = tenantId;
		this.tenantFqdn = tenantFqdn;
		this.name = name;
		this.mediaService = mediaService;

		this.#lobbyPeerMiddleware = createLobbyPeerMiddleware({ room: this });
		this.#initialMediaMiddleware = createInitialMediaMiddleware({ room: this });
		this.#joinMiddleware = createJoinMiddleware({ room: this });
		this.#peerMiddleware = createPeerMiddleware({ room: this });
		this.#moderatorMiddleware = createModeratorMiddleware({ room: this });
		this.#mediaMiddleware = createMediaMiddleware({ room: this });
		this.#lockMiddleware = createLockMiddleware({ room: this });
		this.#lobbyMiddleware = createLobbyMiddleware({ room: this });
		this.#breakoutMiddleware = createBreakoutMiddleware({ room: this });
		this.#chatMiddleware = createChatMiddleware({ room: this, inReconnectState: true });
		this.#privateChatMiddleware = createPrivateChatMiddleware({ room: this });
		this.#mlsMiddleware = createMlsMiddleware({ room: this });
		this.#fileMiddleware = createFileMiddleware({ room: this });
		this.#countdownTimerMiddleware = createCountdownTimerMiddleware({ room: this });
		this.#drawingMiddleware = createDrawingMiddleware({ room: this });
		this.#botJobsMiddleware = createBotJobsMiddleware({ room: this });
		
		this.#middlewaresByName = {
			peer: this.#peerMiddleware,
			lobby: this.#lobbyMiddleware,
			moderator: this.#moderatorMiddleware,
			media: this.#mediaMiddleware,
			lock: this.#lockMiddleware,
			mls: this.#mlsMiddleware,
			breakout: this.#breakoutMiddleware,
			chat: this.#chatMiddleware,
			privateChat: this.#privateChatMiddleware,
			file: this.#fileMiddleware,
			countdownTimer: this.#countdownTimerMiddleware,
			drawing: this.#drawingMiddleware,
		};

		this.#allMiddlewares = [
			this.#lobbyPeerMiddleware,
			this.#initialMediaMiddleware,
			this.#joinMiddleware,
			this.#peerMiddleware,
			this.#moderatorMiddleware,
			this.#mediaMiddleware,
			this.#lockMiddleware,
			this.#lobbyMiddleware,
			this.#breakoutMiddleware,
			this.#chatMiddleware,
			this.#privateChatMiddleware,
			this.#mlsMiddleware,
			this.#fileMiddleware,
			this.#countdownTimerMiddleware,
			this.#drawingMiddleware,
			this.#botJobsMiddleware,
		];
	}

	@skipIfClosed
	public close() {
		logger.debug('close() [id: %s]', this.id);

		this.closed = true;
		clearTimeout(this.#timeLimitTimer);
		this.botJobs.close();

		if (this.activeMeetingToken) this.sendMeetingActivity();
		this.stopMeetingActivity();
		this.#attendance?.end();
		this.signedInPeers.close();

		// Copies: a close that removes its item from the list it is in would skip the next item.
		[ ...this.pendingPeers.items ].forEach((p) => p.close());
		[ ...this.peers.items ].forEach((p) => p.close());
		[ ...this.lobbyPeers.items ].forEach((p) => p.close());
		this.breakoutRooms.forEach((r) => r.close());
		[ ...this.routers.items ].forEach((r) => r.close());

		this.routers.clear();
		this.mediaNodes.clear();
		this.pendingPeers.clear();
		this.peers.clear();
		this.lobbyPeers.clear();
		this.breakoutRooms.clear();

		this.emit('close');
	}

	// Bots neither keep a room open nor count as participants, so a room with only
	// bots left is empty and closes; the bots are disconnected with it.
	public get empty(): boolean {
		return ![
			...this.waitingPeers.items,
			...this.pendingPeers.items,
			...this.peers.items,
			...this.lobbyPeers.items,
		].some((p) => !p.headless);
	}

	// Whether the peer is anywhere in this room: joined, admitted, in the lobby or still
	// being checked. A reconnect is only accepted into the room the peer is in.
	public holds(peer: Peer): boolean {
		return [ this.waitingPeers, this.pendingPeers, this.peers, this.lobbyPeers ]
			.some((list) => list.items.includes(peer));
	}

	// Clients key peers by id, so a second peer under an id the room already holds could
	// not be seen or removed by them.
	private holdsOtherWithId(peer: Peer): boolean {
		return [ this.waitingPeers, this.pendingPeers, this.peers, this.lobbyPeers ]
			.some((list) => list.items.some((p) => p !== peer && p.id === peer.id));
	}

	public get participants(): Peer[] {
		return this.peers.items.filter((p) => !p.headless);
	}

	public addMediaNode(mediaNode: MediaNode): void {
		if (this.mediaNodes.has(mediaNode)) return;

		// Safety net: a region-limited tenant must never have a media node from
		// a disallowed region in its room. If we get here, the candidate filter
		// in MediaService.getCandidates was bypassed and we have a real bug —
		// log loudly rather than silently leak data into the wrong region.
		if (this.allowedMediaNodeRegions?.length) {
			const nodeCountry = this.mediaService.getNodeCountry(mediaNode);
			const nodeRegions = countryToRegions(nodeCountry);
			const allowedSet = this.allowedMediaNodeRegions;
			const matches = nodeRegions.some((r) => allowedSet.includes(r));

			if (!matches) {
				logger.error(
					{
						roomId: this.id,
						tenantId: this.tenantId,
						mediaNodeHostname: mediaNode.hostname,
						nodeCountry,
						nodeRegions,
						allowedMediaNodeRegions: this.allowedMediaNodeRegions,
					},
					'addMediaNode() refused: none of the node\'s regions are in tenant policy. This indicates a bug in candidate selection.'
				);

				return;
			}
		}

		this.mediaNodes.add(mediaNode);
	}

	public addRouter(router: Router): void {
		if (this.routers.has(router)) return;
		this.routers.add(router);

		// Single close handler per router. When a router closes, find all
		// peers that were using it and reset/reassign them. This avoids
		// O(n) close listeners when many peers share the same router.
		router.once('close', () => {
			this.routers.remove(router);

			if (this.closed) return;

			for (const peer of this.peers.items) {
				if (peer.router === router) {
					peer.routerReset();
					this.assignRouter(peer);
				}
			}
		});
	}

	@skipIfClosed
	public async addPeer(peer: Peer, isReconnect = false): Promise<void> {
		logger.debug('addPeer() [id: %s]', peer.id);

		peer.once('close', () => this.removePeer(peer));
		peer.on('managedIdChanged', () => this.signedInPeers.changed());
		peer.on('permissionsChanged', () => this.signedInPeers.changed());

		if (this.holdsOtherWithId(peer)) {
			logger.warn('addPeer() peerId already in the room [id: %s]', peer.id);

			return peer.close();
		}

		// Cached permissions were checked against this revision: one taken away while the peer waits here is not handed back.
		const revision = this.permissionsRevision;

		try {
			this.waitingPeers.add(peer);

			// This will resolve/reject when we have succeeded/failed to merge the room information from the management service
			const [ error ] = await this.roomReady;

			if (error) throw error;
			if (this.closed) throw new RoomClosedError('room closed');
			if (peer.closed) return;

			// A verified bot is the tenant's own infrastructure and needs no invitation.
			if (!peer.botVerified && (!isReconnect || peer.meetingToken)) {
				const rejection = await admitMeetingToken(this, peer.meetingToken, isReconnect);

				if (this.closed) throw new RoomClosedError('room closed');
				this.trackMeetingActivity();
				if (peer.closed) return;
				if (rejection) return this.rejectMeetingToken(peer, rejection);
			}

			const groupsLoading = loadPeerGroups(this, peer);

			if (groupsLoading) {
				await groupsLoading;

				if (this.closed) throw new RoomClosedError('room closed');
				if (peer.closed) return;
			}

			this.waitingPeers.remove(peer);

			// This will update the permissions of the peer based on what we possibly got from the management service
			updatePeerPermissions(this, peer, false, isReconnect && this.permissionsRevision === revision);

			// The headless flag is the client's own claim, also on a reconnect: a bot passes
			// the lock only with BYPASS_ROOM_LOCK, which the tenant's verified bots get.
			if (isAllowed(this, peer))
				this.allowPeer(peer);
			else
				this.parkPeer(peer);
		} catch (error) {
			logger.error({ err: error }, 'addPeer() failed');

			peer.close();
		}
	}

	private trackMeetingActivity(): void {
		if (!this.activeMeetingToken || this.#meetingActivityTimer) return;

		this.sendMeetingActivity();
		this.#meetingActivityTimer = setInterval(() => this.sendMeetingActivity(), MEETING_ACTIVITY_INTERVAL);
		this.#meetingActivityTimer.unref();
	}

	private sendMeetingActivity(): void {
		const token = this.activeMeetingToken;

		if (!token) return;

		// A closed management service answers undefined rather than a promise.
		Promise.resolve(this.reportMeetingActivity?.(token))
			.catch((err) => logger.warn({ err }, 'sendMeetingActivity() failed [id: %s]', this.id));
	}

	// The meeting this room is bound to was deleted or cancelled; see releaseMeetingToken.
	public releaseMeeting(meetingToken: unknown): boolean {
		if (!releaseMeetingToken(this, meetingToken)) return false;

		logger.debug('releaseMeeting() [id: %s]', this.id);
		this.stopMeetingActivity();

		return true;
	}

	private stopMeetingActivity(): void {
		clearInterval(this.#meetingActivityTimer);
		this.#meetingActivityTimer = undefined;
	}

	public startTimeLimit(minutes: unknown): void {
		const limit = Math.min(Number(minutes), MAX_MEETING_MINUTES);

		if (this.closed || this.timeLimitEndsAt !== undefined || !Number.isFinite(limit) || limit <= 0) return;

		this.timeLimitMinutes = limit;
		this.timeLimitEndsAt = this.creationTimestamp + (limit * 60_000);

		logger.debug('startTimeLimit() [id: %s, minutes: %s]', this.id, limit);

		this.#timeLimitTimer = setTimeout(() => this.endForTimeLimit(), this.timeLimitRemaining);
		this.#timeLimitTimer.unref();
	}

	public get timeLimitRemaining(): number | undefined {
		return this.timeLimitEndsAt === undefined ? undefined : Math.max(0, this.timeLimitEndsAt - Date.now());
	}

	public liftTimeLimitFor(peer: Peer): void {
		if (this.timeLimitEndsAt === undefined || !peer.managedId || peer.headless) return;

		logger.info('liftTimeLimitFor() signed-in participant [id: %s, peerId: %s]', this.id, peer.id);

		clearTimeout(this.#timeLimitTimer);
		this.timeLimitEndsAt = undefined;
		this.timeLimitMinutes = undefined;
		this.notifyPeers('timeLimitLifted', {});
	}

	private endForTimeLimit(): void {
		logger.info('endForTimeLimit() [id: %s, minutes: %s]', this.id, this.timeLimitMinutes);

		[ ...this.peers.items, ...this.pendingPeers.items, ...this.lobbyPeers.items ]
			.forEach((p) => p.notify({ method: 'timeLimitReached', data: {} }));

		this.close();
	}

	private rejectMeetingToken(peer: Peer, refusal: MeetingTokenRefusal): void {
		logger.info('rejectMeetingToken() [id: %s, peerId: %s, reason: %s]', this.id, peer.id, refusal.reason);

		const { reason, startsAt, endsAt } = refusal;

		peer.notify({ method: 'meetingTokenRejected', data: startsAt === undefined ? { reason } : { reason, startsAt, endsAt } });
		peer.close();
	}

	@skipIfClosed
	public reconnectPeer(peer: Peer): void {
		logger.debug('reconnectPeer() [sessionId: %s, id: %s]', this.sessionId, peer.id);

		if (this.lobbyPeers.items.includes(peer)) {
			logger.debug('reconnectPeer() peer is in lobby, re-notifying enteredLobby [id: %s]', peer.id);
			peer.notify({ method: 'enteredLobby', data: { endToEndEncryption: this.endToEndEncryption } });

			return;
		}

		// Only a peer that has joined gets the room's state. An admitted one gets roomReady
		// again and the state with its join, which checks the lock again; one still being
		// checked (meeting token) gets its answer from addPeer on the new connection.
		if (this.pendingPeers.items.includes(peer)) {
			logger.debug('reconnectPeer() peer has not joined yet, re-sending roomReady [id: %s]', peer.id);
			this.notifyRoomReady(peer);

			// The new connection gave up the router the admission had assigned.
			this.assignRouter(peer);

			return;
		}

		if (!this.peers.items.includes(peer)) {
			logger.debug('reconnectPeer() peer is not in the room yet [id: %s]', peer.id);

			return;
		}

		const lobbyPeers = peer.hasPermission(Permission.PROMOTE_PEER)
			? this.lobbyPeers.items.map((p) => (p.peerInfo))
			: [];

		// The whole state of the room, up to megabytes of it: written to the socket and not
		// kept for connection state recovery, where every reconnect would leave one more.
		peer.notifyOnce({
			method: 'peerReconnected',
			data: {
				sessionId: peer.sessionId,
				roomSessionId: this.sessionId,
				creationTimestamp: this.creationTimestamp,
				peers: this.getPeers(peer).map((p) => (p.peerInfo)),
				chatHistory: this.chatHistory,
				fileHistory: this.fileHistory,
				locked: this.locked,
				breakoutRooms: this.getBreakoutRooms().map((b) => (b.breakoutRoomInfo)),
				lobbyPeers,
				drawing: this.drawing,
				countdownTimer: this.countdownTimer,
			}
		});
		roomStateSent(peer);
		this.signedInPeers.reconnected(peer);

		// A job may have changed state while the connection was away.
		if (!peer.headless && this.botProviders.length > 0)
			peer.notify({ method: 'botJobs', data: { sessionId: peer.sessionId, jobs: this.botJobs.inSession(peer.sessionId) } });

		this.assignRouter(peer);
	}

	@skipIfClosed
	public removePeer(peer: Peer): void {
		logger.debug('removePeer() [sessionId: %s, id: %s]', this.sessionId, peer.id);

		this.#allMiddlewares.forEach((m) => peer.pipeline.remove(m));

		this.waitingPeers.remove(peer);
		this.pendingPeers.remove(peer);

		if (this.peers.remove(peer)) this.notifyPeers('peerClosed', { peerId: peer.id }, peer);
		this.#attendance?.leave(peer);
		this.signedInPeers.changed();
		if (this.lobbyPeers.remove(peer)) this.notifyPeersWithPermission('lobby:peerClosed', { peerId: peer.id }, Permission.PROMOTE_PEER, peer);
		if (this.empty) return this.close();

		// The meeting's content belongs to the people in it. A room kept open only by its
		// lobby, or by peers admitted but never joined, must not hand chat, files or the
		// whiteboard to whoever joins next.
		if (!this.peers.items.some((p) => !p.headless))
			this.clearContent();

		ensureUnmanagedModerator(this);
	}

	private clearContent(): void {
		logger.debug('clearContent() [sessionId: %s]', this.sessionId);

		this.chatHistory = [];
		this.fileHistory = [];
		this.drawing = { isEnabled: false, bgColor: 'white', canvasState: [] } as Drawing;
		this.breakoutRooms.forEach((r) => r.close());
		this.breakoutRooms.clear();

		// A new meeting starts a new E2EE group too (see mlsMiddleware).
		this.emit('contentCleared');

		if (this._countdownTimerRef) clearInterval(this._countdownTimerRef as NodeJS.Timeout);
		this._countdownTimerRef = null;
		this.countdownTimer = { isEnabled: true, isStarted: false, remainingTime: '00:00:00', initialTime: '00:00:00' } as CountdownTimer;
	}

	/**
	 * When the room is locked, peers admitted before but not joined yet go back to the
	 * lobby, unless they may pass a lock. Otherwise someone let in while the room was open
	 * could wait, and join the locked meeting later. Peers promoted from the lobby after
	 * the lock was set are admitted on purpose and are not affected. A headless peer is
	 * parked like anyone else: only verified bots carry BYPASS_ROOM_LOCK.
	 */
	@skipIfClosed
	public parkPendingPeersOnLock(): void {
		for (const peer of [ ...this.pendingPeers.items ]) {
			if (peer.hasPermission(Permission.BYPASS_ROOM_LOCK)) continue;

			logger.debug('parkPendingPeersOnLock() [id: %s]', peer.id);

			// No longer admitted: its router and transports go, and a reconnect is not taken
			// for an admitted participant's (see the permission cache in ServerManager).
			peer.admitted = false;
			peer.releaseMedia();
			this.pendingPeers.remove(peer);
			peer.pipeline.remove(this.#initialMediaMiddleware);
			peer.pipeline.remove(this.#joinMiddleware);
			this.parkPeer(peer);
		}
	}

	@skipIfClosed
	private allowPeer(peer: Peer): void {
		logger.debug('allowPeer() [sessionId: %s, id: %s]', this.sessionId, peer.id);

		peer.admitted = true;

		this.assignRouter(peer);

		this.pendingPeers.add(peer);
		peer.pipeline.use(this.#initialMediaMiddleware, this.#joinMiddleware);

		this.notifyRoomReady(peer);
	}

	// Admitted, not joined yet: the peer learns the room's settings and then sends join.
	private notifyRoomReady(peer: Peer): void {
		peer.notify({
			method: 'roomReady',
			data: {
				sessionId: this.sessionId,
				creationTimestamp: this.creationTimestamp,

				maxActiveVideos: this.maxActiveVideos,
				breakoutsEnabled: this.breakoutsEnabled,
				chatEnabled: this.chatEnabled,
				filesharingEnabled: this.filesharingEnabled,
				raiseHandEnabled: this.raiseHandEnabled,
				reactionsEnabled: this.reactionsEnabled,
				localRecordingEnabled: this.localRecordingEnabled,
				endToEndEncryption: this.endToEndEncryption,
				attendanceDays: this.keepsAttendanceOf(peer) ? this.attendanceDays : undefined,

				settings: this.settings,
			}
		});
	}

	private keepsAttendanceOf(peer: Peer): boolean {
		return Boolean(this.attendanceDays) && !peer.headless;
	}

	private trackAttendance(peer: Peer): void {
		if (!this.reportAttendance || !this.keepsAttendanceOf(peer)) return;

		if (!this.#attendance || this.#attendance.ended)
			this.#attendance = new Attendance({ roomId: this.id, meetingToken: this.activeMeetingToken, send: this.reportAttendance });

		this.#attendance.join(peer);
	}

	@skipIfClosed
	private parkPeer(peer: Peer): void {
		logger.debug('parkPeer() [id: %s]', peer.id);

		// In an unmanaged room the first to arrive is made moderator before the lock is
		// checked; parked, it is not, and is let in with the default role only. A bot keeps
		// the bot profile.
		if (!this.managedId && !peer.headless) peer.permissions = lobbyPermissions(this);

		this.lobbyPeers.add(peer);
		this.signedInPeers.changed();
		peer.pipeline.use(this.#lobbyPeerMiddleware);
		peer.notify({ method: 'enteredLobby', data: { endToEndEncryption: this.endToEndEncryption } });

		this.notifyPeersWithPermission('parkedPeer', { peerId: peer.id }, Permission.PROMOTE_PEER);
	}

	@skipIfClosed
	public joinPeer(peer: Peer): void {
		logger.debug('joinPeer() [id: %s]', peer.id);

		peer.pipeline.remove(this.#joinMiddleware);
		this.pendingPeers.remove(peer);

		if (this.holdsOtherWithId(peer)) {
			logger.warn('joinPeer() peerId already in the room [id: %s]', peer.id);

			return peer.close();
		}

		if (peer.headless) {
			// Placed before the announcement, so peerInfo carries the right session.
			if (peer.botSessionId) {
				// A bot without the tenant's key goes where any participant may go on their own.
				if (!peer.botVerified && (!this.breakoutsEnabled || !this.defaultRole?.permissions.some((p) => p.name === Permission.CHANGE_ROOM))) {
					peer.notify({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
					peer.close();

					return;
				}

				const breakout = this.breakoutRooms.get(peer.botSessionId);

				if (!breakout) {
					peer.notify({ method: 'botRejected', data: { reason: 'sessionNotOpen' } });
					peer.close();

					return;
				}

				breakout.addPeer(peer);
				peer.sessionId = breakout.sessionId;
			}

			peer.pipeline.use(...botProfile.middlewares.map((name) => this.#middlewaresByName[name]));
			peer.pipeline.use(this.#botJobsMiddleware);
		} else {
			peer.pipeline.use(
				this.#peerMiddleware,
				this.#lobbyMiddleware,
				this.#moderatorMiddleware,
				this.#mediaMiddleware,
				this.#lockMiddleware,
				this.#mlsMiddleware,
			);

			if (this.breakoutsEnabled) peer.pipeline.use(this.#breakoutMiddleware);
			if (this.chatEnabled) peer.pipeline.use(this.#chatMiddleware, this.#privateChatMiddleware);
			if (this.filesharingEnabled) peer.pipeline.use(this.#fileMiddleware);
			if (this.countdownTimerEnabled) peer.pipeline.use(this.#countdownTimerMiddleware);
			if (this.drawingEnabled) peer.pipeline.use(this.#drawingMiddleware);
			if (this.botProviders.length > 0) peer.pipeline.use(this.#botJobsMiddleware);
		}

		this.peers.add(peer);
		this.liftTimeLimitFor(peer);
		this.trackAttendance(peer);
		this.signedInPeers.changed();

		// Everyone sees who moderates, so a change is announced to the others; the peer itself
		// learns it from its own permissionAdded / permissionRemoved
		peer.on('moderatorChanged', (moderator: boolean) =>
			this.notifyPeers('peerModeratorChanged', { peerId: peer.id, moderator }, peer));

		// When a peer changes session (breakout rooms), close all consumers
		// where the consumer and producer peers are no longer in the same session.
		// This replaces per-consumer sessionIdChanged listeners with a single
		// listener per peer, avoiding O(n) listener accumulation.
		peer.on('sessionIdChanged', () => {
			// The jobs a participant sees are the ones of the session it is in.
			if (!peer.headless && this.botProviders.length > 0)
				peer.notify({ method: 'botJobs', data: { sessionId: peer.sessionId, jobs: this.botJobs.inSession(peer.sessionId) } });

			// Consumers on this peer (this peer is the consumer)
			for (const consumer of peer.consumers.values()) {
				const producerPeer = this.peers.items.find((p) => p.id === consumer.appData.producerPeerId);

				if (producerPeer && !peer.sameSession(producerPeer))
					consumer.close();
			}

			for (const dataConsumer of peer.dataConsumers.values()) {
				const producerPeer = this.peers.items.find((p) => p.id === dataConsumer.appData.producerPeerId);

				if (producerPeer && !peer.sameSession(producerPeer))
					dataConsumer.close();
			}

			// Consumers on other peers that consume from this peer (this peer is the producer)
			for (const otherPeer of this.peers.items) {
				if (otherPeer === peer) continue;

				for (const consumer of otherPeer.consumers.values()) {
					if (consumer.appData.producerPeerId === peer.id && !otherPeer.sameSession(peer))
						consumer.close();
				}

				for (const dataConsumer of otherPeer.dataConsumers.values()) {
					if (dataConsumer.appData.producerPeerId === peer.id && !otherPeer.sameSession(peer))
						dataConsumer.close();
				}
			}
		});

		this.notifyPeers('newPeer', { ...peer.peerInfo }, peer);

		if (peer.botId) this.botJobs.attach(peer);

		ensureUnmanagedModerator(this);
	}

	@skipIfClosed
	public promoteAllPeers(): void {
		[ ...this.lobbyPeers.items ].forEach((p) => this.promotePeer(p));
	}

	@skipIfClosed
	public promotePeer(peer: Peer): void {
		logger.debug('promotePeer() [id: %s]', peer.id);

		peer.pipeline.remove(this.#lobbyPeerMiddleware);
		this.lobbyPeers.remove(peer);
		this.notifyPeersWithPermission('lobby:promotedPeer', { peerId: peer.id }, Permission.PROMOTE_PEER, peer);
		this.allowPeer(peer);
	}

	@skipIfClosed
	public notifyPeers(method: string, data: unknown, excludePeer?: Peer): void {
		this.getPeers(excludePeer).forEach((p) => p.notify({ method, data }));
	}

	// For changes that every reconnect hands out again with the state of the room (peerReconnected)
	// and that the client then applies, so socket.io does not have to keep them for one recipient
	// after another, and for what is out of date at once. The main-room chat is handed out again;
	// the whiteboard is not: an open one is not redrawn. A dragged object is out of date at once.
	@skipIfClosed
	public notifyPeersOnce(method: string, data: unknown, excludePeer?: Peer): void {
		this.getPeers(excludePeer).forEach((p) => p.notifyOnce({ method, data }));
	}

	@skipIfClosed
	public notifyPeersWithPermission(method: string, data: unknown, permission: Permission, excludePeer?: Peer): void {
		this.getPeers(excludePeer)
			.filter((p) => p.hasPermission(permission))
			.forEach((p) => p.notify({ method, data }));
	}

	// One router assignment per peer, running or waiting to retry. A newer one, as every
	// reconnect starts, replaces it: the older one stops at its next step and does not retry.
	// It starts once the one it replaces has settled, and an attempt that did not give the
	// peer a router is followed by the next no sooner than a retry would be, so reconnecting
	// does not make the media node answer more often.
	#routerAssignments = new WeakMap<Peer, RouterAssignment>();
	// When the peer's last attempt that has not given it a router began.
	#unfinishedAttempts = new WeakMap<Peer, number>();

	private async assignRouter(peer: Peer): Promise<void> {
		if (this.closed || peer.closed) return;

		const previous = this.#routerAssignments.get(peer);

		clearTimeout(previous?.retry);

		const assignment: RouterAssignment = {};

		this.#routerAssignments.set(peer, assignment);

		assignment.running = (async () => {
			await previous?.running;

			const started = this.#unfinishedAttempts.get(peer);
			const wait = started === undefined ? 0 : started + ROUTER_RETRY_INTERVAL - Date.now();

			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			if (this.closed || peer.closed || !this.isCurrentAssignment(peer, assignment)) return;

			return this.runRouterAssignment(peer, assignment);
		})();

		return assignment.running;
	}

	private isCurrentAssignment(peer: Peer, assignment: object): boolean {
		return this.#routerAssignments.get(peer) === assignment;
	}

	private async runRouterAssignment(peer: Peer, assignment: RouterAssignment): Promise<void> {
		// If there is no media node yet, ensure only one "first" assignment runs at a time.
		if (this.mediaNodes.length === 0) {
			if (this.initialRouterAssignment) {
				// Another peer is currently performing the first assignment.
				// Wait for it to finish so we can reuse the sticky media node.
				await this.initialRouterAssignment;

				// After waiting, if the room is now closed or the peer closed, stop.
				if (this.closed || peer.closed || !this.isCurrentAssignment(peer, assignment)) return;

				// Now we can just do a normal assignment (sticky logic will apply).
				return this.doAssignRouter(peer, assignment);
			}

			// We are the first peer to trigger router assignment for this room.
			this.initialRouterAssignment = this.doAssignRouter(peer, assignment);

			try {
				await this.initialRouterAssignment;
			} finally {
				// Clear regardless of success or failure; retries use the same mechanism.
				this.initialRouterAssignment = undefined;
			}

			return;
		}

		// Normal case: room already has at least one media node, stickiness applies.
		return this.doAssignRouter(peer, assignment);
	}

	private async doAssignRouter(
		peer: Peer,
		assignment: RouterAssignment,
		loadedCapabilities?: RtpCapabilities
	): Promise<void> {
		if (this.closed || peer.closed || !this.isCurrentAssignment(peer, assignment)) return;

		this.#unfinishedAttempts.set(peer, Date.now());

		try {
			const [ router, mediaNode ] = await this.mediaService.getRouter(this, peer);

			if (this.closed) throw router.close();

			// Owned by the room before the peer answers, so a peer that never does cannot leave it open,
			// and also when a newer assignment took over meanwhile: the node may have created it for this room.
			this.addRouter(router);

			if (!this.isCurrentAssignment(peer, assignment)) return;

			// The client loads its device once. A router with other capabilities (nodes on different mediasoup
			// versions) needs a fresh device, which lostMediaServer makes the client build.
			if (loadedCapabilities && !isDeepStrictEqual(loadedCapabilities, router.rtpCapabilities)) peer.routerReset();

			let iceServers = [] as IceServer[];

			if (mediaNode.turnHostname && mediaNode.turnports)
				iceServers = getIceServers({ hostname: mediaNode.turnHostname, turnports: mediaNode.turnports, ...getCredentials(peer.id, mediaNode.secret, 3600) });
	
			const mediaConfigResult = await peer.request({
				method: 'mediaConfiguration',
				data: {
					routerRtpCapabilities: router.rtpCapabilities,
					iceServers,
				}
			}) as { rtpCapabilities: RtpCapabilities } | undefined;

			if (!mediaConfigResult)
				throw new Error('mediaConfiguration request returned no result');

			const { rtpCapabilities } = mediaConfigResult;

			// Answered on a connection a newer assignment has replaced.
			if (!this.isCurrentAssignment(peer, assignment)) return;

			// What the client sent; consuming reads it without further checks.
			if (!isRtpCapabilities(rtpCapabilities)) throw new Error('invalid rtpCapabilities');

			// Quietly to the next router: nothing on the client uses this one yet, and transport requests wait
			// on the still pending routerReady. A reset would show the client an error, restart its mic and
			// camera, and could let a transport request sent for this router land next to the new one.
			// doAssignRouter, not assignRouter: during the first assignment that would wait on itself.
			if (router.closed) return this.doAssignRouter(peer, assignment, router.rtpCapabilities);

			this.addMediaNode(mediaNode);
			this.#unfinishedAttempts.delete(peer);
			peer.router = router;
			peer.resolveRouterReady(router);
			
			peer.rtpCapabilities = rtpCapabilities;
		} catch (error) {
			// A replaced assignment neither tells the client nor tries again.
			if (!this.isCurrentAssignment(peer, assignment)) return;

			logger.error({ err: error }, 'assignRouter() failed');

			peer.notify({ method: 'noMediaServer' });

			assignment.retry = setTimeout(() => {
				if (this.isCurrentAssignment(peer, assignment)) void this.assignRouter(peer);
			}, ROUTER_RETRY_INTERVAL);
		}
	}

	public getPeers(excludePeer?: Peer): Peer[] {
		return this.peers.items.filter((p) => p !== excludePeer);
	}

	public getBreakoutRooms(): BreakoutRoom[] {
		return Array.from(this.breakoutRooms.values());
	}

	// Every session of a user in this room: one login may be here with several tabs or devices.
	public getPeersByManagedId(managedId: string): Peer[] {
		return [ ...this.peers.items, ...this.pendingPeers.items, ...this.lobbyPeers.items ]
			.filter((p) => p.managedId === managedId);
	}

	public getPeersByGroupId(groupId: string): Peer[] {
		return [
			...this.peers.items.filter((p) => p.groupIds.includes(groupId)),
			...this.pendingPeers.items.filter((p) => p.groupIds.includes(groupId)),
			...this.lobbyPeers.items.filter((p) => p.groupIds.includes(groupId))
		];
	}

	public getPeerById(peerId: string): Peer | undefined {
		return this.peers.items.find((p) => p.id === peerId);
	}
}
