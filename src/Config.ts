import { MediaNodeConfig } from './MediaService';
import { RoomRole } from './common/types';
import type { SuspiciousClientsConfig } from './common/suspiciousClients';
import fs from 'fs';

let config: Config;

// Path of the config file: CONFIG_FILE, or ./config/config.json
export const configFilePath = (): string => process.env.CONFIG_FILE || './config/config.json';

export function getConfig(): Config {
	if (!config) {
		try {
			const rawConfig = fs.readFileSync(configFilePath(), 'utf8');

			config = JSON.parse(rawConfig);
		// eslint-disable-next-line no-unused-vars, @typescript-eslint/no-unused-vars
		} catch (e) {
			config = {
				listenHost: '0.0.0.0',
				listenPort: '8443',
				defaultRoomSettings: {
					defaultRole: {
						name: 'Default',
						description: 'Default role',
						permissions: [
							{ name: 'SEND_CHAT' },
							{ name: 'SHARE_AUDIO' },
							{ name: 'SHARE_VIDEO' },
							{ name: 'SHARE_SCREEN' },
							{ name: 'SHARE_EXTRA_VIDEO' },
							{ name: 'SHARE_FILE' },
							{ name: 'CHANGE_ROOM' }
						]
					}
				}
			};
		}
	}

	return config;
}

export interface Config {
	listenHost: string;
	listenPort: string;
	// Addresses (IP or CIDR) of proxies whose X-Forwarded-For is believed. Default: loopback and
	// private networks, where the shipped nginx proxy runs.
	trustedProxies?: string[];
	tls?: {
		cert: string;
		key: string;
	};
	managementService?: {
		host: string;
		jwtPublicKeys: string[];
	};
	defaultRoomSettings?: {
		defaultRole?: RoomRole;
		locked?: boolean;
		maxActiveVideos?: number;
		breakoutsEnabled?: boolean;
		chatEnabled?: boolean;
		filesharingEnabled?: boolean;
		raiseHandEnabled?: boolean;
		reactionsEnabled?: boolean;
		localRecordingEnabled?: boolean;
		endToEndEncryption?: boolean;
		tracker?: string;
		maxFileSize?: number;
		maxMeetingMinutesUnmanaged?: number;
	};
	mediaNodes?: MediaNodeConfig[];
	countryToRegion?: Record<string, string | string[]>;
	defaultAllowedMediaNodeRegions?: string[];
	maxBotJobsPerRoom?: number;
	// Bot provider hosts on a private network that the room server may call.
	botProviderPrivateHosts?: string[];
	clientMonitoring?: ClientMonitoringConfig;
	suspiciousClients?: SuspiciousClientsConfig;
}

export interface ClientMonitoringConfig {
	roomInfo?: boolean;
	obfuscateRoomName?: boolean;
}
