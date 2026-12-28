import { asBotType, BotRejection } from './common/botProfile';
import { resolveClientIp } from './common/clientAddress';
import { IOServerConnection } from './common/IOServerConnection';
import { BaseConnection, Logger, skipIfClosed } from 'edumeet-common';
import { verifyPeer } from './common/token';
import MediaService from './MediaService';
import { Peer } from './Peer';
import Room from './Room';
import { limitHit } from './common/suspiciousClients';
import { MAX_ACTIVE_BOT_JOBS, MAX_BOT_JOBS_LIMIT } from './BotJobs';
import ManagementService from './ManagementService';
import { RoomSettings } from './common/types';
import { getConfig } from './Config';

const logger = new Logger('ServerManager');
const config = getConfig();

interface ServerManagerOptions {
	mediaService: MediaService;
	peers: Map<string, Peer>;
	rooms: Map<string, Room>;
	managedPeers: Map<string, Set<Peer>>;
	managedRooms: Map<string, Room>;
	managementService?: ManagementService;
}

interface ReconnectEntry {
	roomSession: string;
	peerId: string;
	permissions: string[];
	headless: boolean;
	botVerified: boolean;
	botId?: string;
	permissionsRevision: number;
}

export default class ServerManager {
	public closed = false;
	public peers: Map<string, Peer>;
	public rooms: Map<string, Room>;
	public managedRooms: Map<string, Room>; // Mapped by ID from management service
	public managedPeers: Map<string, Set<Peer>>; // Mapped by ID from management service
	public mediaService: MediaService;
	public managementService?: ManagementService;

	// Cache permissions for peers that closed during a network disconnect so they
	// can be restored if the peer reconnects slowly (after the 5-second window).
	// Keyed by reconnectKey (which is reset on intentional leave, so stale entries
	// never match a new session). Entries expire after 120 seconds.
	// An entry is redeemed only by the same kind of peer (participant, bot, verified bot),
	// and only while the room has revoked no rights since it was written. There is at most
	// one entry per room session and peerId: a peer registered under the id drops the older
	// ones, so a key staged before a kick or a rejoin cannot be redeemed afterwards.
	private reconnectPermissionsCache = new Map<string, ReconnectEntry>();

	private forgetReconnectEntries(roomSession: string, peerId: string): void {
		for (const [ key, entry ] of this.reconnectPermissionsCache) {
			if (entry.roomSession === roomSession && entry.peerId === peerId)
				this.reconnectPermissionsCache.delete(key);
		}
	}

	constructor({ mediaService, peers, rooms, managedPeers, managedRooms, managementService }: ServerManagerOptions) {
		logger.debug('constructor()');

		this.mediaService = mediaService;
		this.peers = peers;
		this.rooms = rooms;
		this.managedPeers = managedPeers;
		this.managedRooms = managedRooms;
		this.managementService = managementService;
	}

	@skipIfClosed
	public close() {
		logger.debug('close()');

		this.closed = true;

		this.mediaService.close();
		// Let go of the bot jobs before anything closes: a room that empties would stop
		// them at their providers, and they are meant to run on for the bots that come
		// back after a restart.
		this.rooms.forEach((r) => r.botJobs.close({ keepJobs: true }));
		this.peers.forEach((p) => p.close());
		this.rooms.forEach((r) => r.close());

		this.managedRooms.clear();
		this.peers.clear();
		this.rooms.clear();
	}

	@skipIfClosed
	public async handleConnection(
		connection: BaseConnection,
		peerId: string,
		roomId: string,
		tenantFqdn: string,
		reconnectKey: string,
		displayName?: string,
		token?: string,
		meetingToken?: string,
		headless = false,
		botToken?: string,
		botTypeText?: string,
		botSession?: string,
		botIdText?: string,
	): Promise<void> {
		logger.debug(
			{ peerId, displayName, roomId, tenantFqdn, headless },
			'handleConnection() init params'
		);

		let tenantId = 0;

		// A client that disconnects during an await must not leave a Peer, Room and router
		// behind: the connection's close has already fired, so nothing would release them.
		const gone = () => (connection as unknown as { closed?: boolean }).closed === true;

		if (this.managementService) {
			tenantId = await this.managementService.getTenantFromFqdn(tenantFqdn);

			if (gone()) return;
		}

		logger.debug(
			{ tenantId },
			'handleConnection() tenantId'
		);

		const managedId = token ? verifyPeer(token, tenantId) : undefined;

		logger.debug(
			{ peerManagedId: managedId },
			'handleConnection() peerManagedId'
		);

		let room = this.rooms.get(`${tenantId}/${roomId}`);
		let peer = this.peers.get(peerId);

		if (peer) {
			logger.debug('handleConnection() there is already a Peer with same peerId [peerId: %s]', peerId);

			// A reconnect needs the peer's reconnectKey and the room the peer is in. Both peerId
			// and reconnectKey are chosen by the client, so without the room check anyone could
			// reconnect into any live room. A missing room and a wrong one are refused alike.
			if (reconnectKey === peer.reconnectKey && room?.holds(peer)) {
				logger.debug('handleConnection() reconnectKey equal, doing socket swap [peerId: %s]', peerId);

				// Each one makes the server encode and send the state of the room.
				if (!peer.reconnects.take()) {
					limitHit(resolveClientIp((connection as unknown as IOServerConnection).address));

					throw new Error('Too many reconnects');
				}

				peer.switchConnection(connection);
				room.reconnectPeer(peer);

				return;
			} else {
				logger.debug('handleConnection() reconnectKey not equal, rejecting new connection [peerId: %s]', peerId);
				throw new Error('Invalid reconnectKey');
			}
		}

		// A socket that recovered a session whose peer is gone joins as a new participant. After a
		// network failure longer than the reconnect window, a whole lecture hall comes back this way.
		// The adapter has already limited what such a session is handed back.

		let botVerified = false;
		let botCredentialId: number | undefined;
		let botId: string | undefined;

		if (headless) {
			const address = resolveClientIp((connection as unknown as IOServerConnection).address) ?? '';
			const rejectBot = (reason: BotRejection): void => {
				logger.info('handleConnection() bot refused [roomId: %s, tenantId: %s, address: %s, reason: %s]', roomId, tenantId, address, reason);
				connection.notify({ method: 'botRejected', data: { reason } });
				connection.close();
			};

			// A bot never opens a room: it joins one that has participants in it.
			if (!room || room.empty) return rejectBot('roomNotOpen');

			if (tenantId > 0 && this.managementService) {
				// verifyBot is skipped while the management service closes, and then answers nothing.
				const verdict = await this.managementService.verifyBot({ tenantId, botToken, address });

				if (!verdict?.allowed) return rejectBot(verdict?.reason ?? 'botsNotAllowed');

				botVerified = verdict.verified;
				botCredentialId = verdict.credentialId;

				// A key for some kinds of job cannot come in as another kind.
				const claimed = asBotType(botTypeText);

				if (verdict.jobTypes?.length && claimed && !verdict.jobTypes.includes(claimed)) return rejectBot('botTokenRejected');

				// The room may have emptied and closed during the round trip; addPeer on a
				// closed room does nothing and would leave the bot hanging without an answer.
				room = this.rooms.get(`${tenantId}/${roomId}`);

				if (!room || room.closed || room.empty) return rejectBot('roomNotOpen');
			}

			// The bot was sent to the room by this host, which may be another name of the
			// tenant than the one the room was opened on.
			const botHost = tenantFqdn.toLowerCase().replace(/\.$/, '');

			// The room's providers are known once it is ready; a bot asked about before then
			// would be taken for none of them.
			// A room that closes before it is ready never gets so.
			if (botIdText && botVerified) {
				const waited = room;
				let onClose: () => void = () => undefined;
				const closing = new Promise<[ Error ]>((resolve) => {
					onClose = () => resolve([ new Error('room closed') ]);
				});

				waited.once('close', onClose);

				const [ notReady ] = await Promise.race([ waited.roomReady, closing ]).finally(() => waited.off('close', onClose));

				if (notReady || waited.closed || waited.empty) return rejectBot('roomNotOpen');
			}

			// A breakout room may be empty, it only has to exist; it is looked up again
			// at join, when the bot is actually placed in it. One that is gone after a restart
			// of this server leaves its bot's jobs running at the provider, which is told.
			if (botSession && !room.breakoutRooms.get(botSession)) {
				if (botIdText && botVerified) room.botJobs.release({ botId: botIdText, credentialId: botCredentialId, sessionId: botSession, host: botHost });

				return rejectBot('sessionNotOpen');
			}

			// Only a bot the tenant vouches for can run jobs; from any other the id is dropped.
			if (botIdText && botVerified) {
				const { known, rejection } = await room.botJobs.admit({ botId: botIdText, credentialId: botCredentialId, botType: asBotType(botTypeText), sessionId: botSession, host: botHost });

				if (rejection) return rejectBot(rejection);
				if (known) botId = botIdText;

				// Asking the provider about a returning bot takes a round trip too.
				if (room.closed || room.empty) return rejectBot('roomNotOpen');
			}
		}

		if (gone()) return;

		// The peerId was checked before the awaits above; another connection with the same id
		// may have registered meanwhile. From here to peers.set nothing awaits.
		if (this.peers.has(peerId)) {
			logger.debug('handleConnection() peerId taken during the connection checks [peerId: %s]', peerId);
			throw new Error('peerId in use');
		}

		if (!room) {
			logger.debug('handleConnection() new room [roomId: %s, tenantId: %s]', roomId, tenantId);

			room = new Room({ id: roomId, tenantId, tenantFqdn, mediaService: this.mediaService });

			this.rooms.set(`${tenantId}/${roomId}`, room);

			room.once('close', () => {
				logger.debug('handleConnection() room closed [roomId: %s]', roomId);

				this.rooms.delete(`${tenantId}/${roomId}`);

				if (room?.managedId) this.managedRooms.delete(room.managedId);
			});

			if (config.defaultRoomSettings) {
				const {
					defaultRole,
					maxActiveVideos = 12,
					locked = false,
					breakoutsEnabled = true,
					chatEnabled = true,
					raiseHandEnabled = true,
					reactionsEnabled = true,
					filesharingEnabled = true,
					localRecordingEnabled = true,
					endToEndEncryption = false,
					tracker=undefined,
					maxFileSize = 100_000_000
				} = config.defaultRoomSettings;

				room.tracker = tracker;
				if (maxFileSize)
					room.maxFileSize = maxFileSize;
				room.defaultRole = defaultRole;
				room.maxActiveVideos = maxActiveVideos;
				room.locked = locked;
				room.breakoutsEnabled = breakoutsEnabled;
				room.chatEnabled = chatEnabled;
				room.raiseHandEnabled = raiseHandEnabled;
				room.reactionsEnabled = reactionsEnabled;
				room.filesharingEnabled = filesharingEnabled;
				room.localRecordingEnabled = localRecordingEnabled;
				room.endToEndEncryption = endToEndEncryption;
			}

			void this.initializeManagedRoom(room, roomId, tenantId);
		}

		let isReconnect = false;

		// Permissions are restored only into the room they were held in: the reconnectKey is
		// the client's choice, and moderator rights of one room must not open another.
		// Bound to the room's session, not its name: a meeting opened later under the same
		// name is another room, and its rights are not the old moderator's.
		const saved = this.reconnectPermissionsCache.get(reconnectKey);
		const roomSession = room.sessionId;
		// and, for a participant, to the peer it was cached for: the key alone is the client's.
		// A bot comes back after a long disconnect with a new peer id but its key (see
		// ServerManager.bots tests), so for a bot the key and the room session decide.
		// The headless flag is the client's own claim; only a bot the management service
		// verified may come back under a new peer id.
		// A verified bot under a new peer id must be the same bot: one that runs jobs is known by
		// its botId, which another bot of the tenant cannot take over.
		const samePeer = saved?.peerId === peerId || (Boolean(headless) && botVerified && saved?.botId === botId);
		// A bot's admission is not a participant's, nor the other way round.
		const sameKind = saved?.headless === Boolean(headless) && saved?.botVerified === botVerified;
		// Rights revoked while the peer was away are not handed back from the cache.
		const notRevoked = saved?.permissionsRevision === room.permissionsRevision;
		const savedPermissions = saved?.roomSession === roomSession && samePeer && sameKind && notRevoked
			? saved.permissions
			: undefined;

		if (savedPermissions) {
			isReconnect = true;
			this.reconnectPermissionsCache.delete(reconnectKey);
		}

		// The peer is back under this id, so no older entry of it may be redeemed later.
		this.forgetReconnectEntries(roomSession, peerId);

		peer = new Peer({ id: peerId, managedId, sessionId: room.sessionId, displayName, connection, reconnectKey, permissions: savedPermissions, meetingToken, headless, botVerified, botType: asBotType(botTypeText), botSessionId: botSession, botId });

		this.peers.set(peerId, peer);

		if (managedId) {
			let set = this.managedPeers.get(managedId);

			if (!set) {
				set = new Set<Peer>();
				this.managedPeers.set(managedId, set);
			}

			set.add(peer);
		}

		peer.on('managedIdChanged', (oldId?: string, newId?: string) => {
			if (oldId) {
				const oldSet = this.managedPeers.get(oldId);

				if (oldSet) {
					oldSet.delete(peer);

					if (oldSet.size === 0) {
						this.managedPeers.delete(oldId);
					}
				}
			}

			if (newId) {
				let newSet = this.managedPeers.get(newId);

				if (!newSet) {
					newSet = new Set<Peer>();

					this.managedPeers.set(newId, newSet);
				}

				newSet.add(peer);
			}
		});

		peer.once('close', () => {
			logger.debug('handleConnection() peer closed [peerId: %s]', peerId);

			// Cache permissions so they can be restored on slow reconnect
			// (> 5 s window). The reconnectKey is reset on intentional leave,
			// so stale entries will never match a fresh join.
			const perms = peer.permissions;

			// A bot has no permissions to restore; it is cached all the same, so its long
			// reconnect is not asked for a meeting token again. It does not get past a lock
			// this way: Room.addPeer decides that by permissions alone.
			// Only a peer that was let in, and only from a room still open: a kick resets
			// admitted and closing the meeting closes the room, and the reconnectKey is the
			// client's choice, so a peer the room removed would otherwise get its rights back.
			if (peer.admitted && !room.closed && (perms.length > 0 || peer.headless)) {
				const entry: ReconnectEntry = {
					roomSession,
					peerId: peer.id,
					permissions: perms,
					headless: peer.headless,
					botVerified: peer.botVerified,
					botId: peer.botId,
					permissionsRevision: room.permissionsRevision,
				};
				const key = peer.reconnectKey;

				this.forgetReconnectEntries(roomSession, peer.id);
				this.reconnectPermissionsCache.set(key, entry);

				setTimeout(
					() => {
						if (this.reconnectPermissionsCache.get(key) === entry) this.reconnectPermissionsCache.delete(key);
					},
					120_000 // > max reconnect time (~95 s with 10 attempts + randomization)
				);
			}

			const peerManagedId = peer.managedId;

			if (peerManagedId) {
				const set = this.managedPeers.get(peerManagedId);

				if (set) {
					set.delete(peer);

					if (set.size === 0)
						this.managedPeers.delete(peerManagedId);
				}
			}

			// Only its own entry: another peer may hold the id by now.
			if (this.peers.get(peerId) === peer) this.peers.delete(peerId);
		});

		room.addPeer(peer, isReconnect);
	}

	private async initializeManagedRoom(room: Room, roomId: string, tenantId: number): Promise<void> {
		try {
			if (this.closed) return;

			// Tenant policy (incl. allowedMediaNodeRegions) must be loaded before
			// the first peer's router is assigned. Both this fetch and getRoom
			// below complete before resolveRoomReady fires, and Room.addPeer
			// awaits roomReady, so MediaService.getCandidates sees consistent
			// tenant data on every call.
			const tenant = await this.managementService?.getTenant(tenantId);

			if (room.closed) return;

			// Per-tenant value wins; otherwise fall back to deployment-level
			// default. Deployments that don't mix regions can leave both unset
			// and get the historical "no restriction" behaviour for unmanaged
			// rooms / FQDNs not in the tenant DB.
			const regions = tenant?.allowedMediaNodeRegions?.length
				? tenant.allowedMediaNodeRegions
				: config.defaultAllowedMediaNodeRegions;

			if (typeof tenant?.locale === 'string' && tenant.locale) room.locale = tenant.locale;
			room.showsUserDetails = [ false, 0 ].includes(tenant?.hideUserDetails as boolean | number);

			const configBotJobs = config.maxBotJobsPerRoom;
			const serverBotJobs = Number.isInteger(configBotJobs) && Number(configBotJobs) >= 1 && Number(configBotJobs) <= MAX_BOT_JOBS_LIMIT
				? Number(configBotJobs)
				: MAX_ACTIVE_BOT_JOBS;
			const tenantBotJobs = Number(tenant?.maxBotJobsPerRoom);

			room.maxBotJobs = typeof tenant?.maxBotJobsPerRoom !== 'boolean' && Number.isInteger(tenantBotJobs) && tenantBotJobs > 0
				? Math.min(tenantBotJobs, serverBotJobs)
				: serverBotJobs;

			const recipientsSource = this.managementService;

			if (tenantId > 0 && recipientsSource)
				room.resolveBotRecipients = (userIds) => recipientsSource.getBotRecipients(tenantId, userIds);

			if (regions?.length) {
				room.allowedMediaNodeRegions = regions;
			}

			// Read once: a room does not follow later changes to its tenant's providers.
			// Asked alongside the room, so opening a room waits no longer than before.
			const botProviders = tenantId > 0 && this.managementService ? this.managementService.getBotProviders(tenantId) : undefined;

			const managementService = this.managementService;
			const managedRoom = await managementService?.getRoom(roomId, tenantId);

			if (room.closed) return;

			// getBotProviders never rejects; a failure reads as no providers.
			if (botProviders) room.botProviders = await botProviders;

			if (room.closed) return;

			if (managedRoom) {
				// id = 0 is the virtual "fallback" room created in ManagementService
				const isFallbackDefault = Number(managedRoom.id) === 0;

				if (!isFallbackDefault) {
					// === REAL MANAGED ROOM (from mgmt DB) ===
					logger.debug(
						'handleConnection() room is managed [roomId: %s, tenantId: %s, managedId: %s]',
						roomId,
						tenantId,
						managedRoom.id
					);

					room.managedId = String(managedRoom.id);

					// copy everything as before
					room.name = managedRoom.name;
					room.description = managedRoom.description;
					room.owners = managedRoom.owners;
					room.groupRoles = managedRoom.groupRoles;
					room.userRoles = managedRoom.userRoles;
					room.defaultRole = managedRoom.defaultRole;
					room.defaultRoleFromTenant = Boolean(managedRoom.defaultRoleFromTenant);

					room.maxActiveVideos = managedRoom.maxActiveVideos;
					room.locked = managedRoom.locked;
					room.meetingsOnly = Boolean(managedRoom.meetingsOnly);
					room.attendanceDays = managedRoom.attendanceDays;
					if (managementService) {
						room.validateMeetingToken = (meetingToken) => managementService.lookupMeetingToken(managedRoom.id, meetingToken);
						room.loadGroupIds = (userId) => managementService.getUserGroupIds(userId);
						room.reportMeetingActivity = (meetingToken) => managementService.reportMeetingActivity(managedRoom.id, meetingToken);
						room.reportAttendance = (report) => managementService.reportAttendance(managedRoom.id, report);
						room.loadAccounts = (userIds) => managementService.getAccounts(userIds);
					}
					if (managedRoom.maxFileSize)
						room.maxFileSize = managedRoom.maxFileSize;
					// TODO remove after it is part of mgmt service
					if (managedRoom.tracker)
						room.tracker = managedRoom.tracker;

					room.breakoutsEnabled = managedRoom.breakoutsEnabled;
					room.chatEnabled = managedRoom.chatEnabled;
					room.raiseHandEnabled = managedRoom.raiseHandEnabled;
					room.reactionsEnabled = managedRoom.reactionsEnabled;
					room.filesharingEnabled = managedRoom.filesharingEnabled;
					room.localRecordingEnabled = managedRoom.localRecordingEnabled;
					// resolved in ManagementService.getRoom (room value ?? tenant default ?? config); keep config fallback if absent
					room.endToEndEncryption = managedRoom.endToEndEncryption ?? room.endToEndEncryption;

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

					this.managedRooms.set(String(managedRoom.id), room);
				} else {
					// === FALLBACK VIRTUAL ROOM (defaults) ===
					// There is no real room in mgmt DB; only tenant/room defaults.
					// Treat this as UNMANAGED: do NOT set room.managedId or managedRooms,
					// and only override fields that are actually configured in fallback.
					logger.debug(
						'handleConnection() room has management defaults only (fallback), treating as UNMANAGED [roomId: %s, tenantId: %s]',
						roomId,
						tenantId
					);

					// Don't touch name / description / owners / roles unless present.
					if (managedRoom.defaultRole) {
						room.defaultRole = managedRoom.defaultRole;
						room.defaultRoleFromTenant = Boolean(managedRoom.defaultRoleFromTenant);
					}

					// numbers / booleans: only override if explicitly defined
					if (typeof managedRoom.maxActiveVideos === 'number')
						room.maxActiveVideos = managedRoom.maxActiveVideos;

					if (typeof managedRoom.disableUnmanaged === 'boolean')
						room.disableUnmanaged = managedRoom.disableUnmanaged;

					if (typeof managedRoom.locked === 'boolean')
						room.locked = managedRoom.locked;

					if (managedRoom.maxFileSize)
						room.maxFileSize = managedRoom.maxFileSize;

					// TODO remove after it is part of mgmt service
					if (managedRoom.tracker)
						room.tracker = managedRoom.tracker;

					if (typeof managedRoom.breakoutsEnabled === 'boolean')
						room.breakoutsEnabled = managedRoom.breakoutsEnabled;

					if (typeof managedRoom.chatEnabled === 'boolean')
						room.chatEnabled = managedRoom.chatEnabled;

					if (typeof managedRoom.raiseHandEnabled === 'boolean')
						room.raiseHandEnabled = managedRoom.raiseHandEnabled;

					if (typeof managedRoom.reactionsEnabled === 'boolean')
						room.reactionsEnabled = managedRoom.reactionsEnabled;

					if (typeof managedRoom.filesharingEnabled === 'boolean')
						room.filesharingEnabled = managedRoom.filesharingEnabled;

					if (typeof managedRoom.localRecordingEnabled === 'boolean')
						room.localRecordingEnabled = managedRoom.localRecordingEnabled;

					if (typeof managedRoom.endToEndEncryption === 'boolean')
						room.endToEndEncryption = managedRoom.endToEndEncryption;

					// Settings: only override logo/background if they are non-empty.
					const currentSettings: RoomSettings = room.settings ?? {} as RoomSettings;

					if (managedRoom.logo)
						currentSettings.logo = managedRoom.logo;

					if (managedRoom.background)
						currentSettings.background = managedRoom.background;

					// Do NOT touch codec/audio/screen sharing settings here:
					// constructor + config.defaultRoomSettings already set sane defaults.

					room.settings = currentSettings;
				}
			}

			if (!room.managedId)
				room.startTimeLimit(managedRoom?.maxMeetingMinutesUnmanaged ?? config.defaultRoomSettings?.maxMeetingMinutesUnmanaged);

			room.resolveRoomReady();
		} catch (error) {
			logger.error(
				{ roomId, tenantId, err: error },
				'handleConnection() error while getting room'
			);

			room.rejectRoomReady(error as Error);
		}
	}
}
