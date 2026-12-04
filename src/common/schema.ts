import { object, z } from 'zod';
import net from 'net';

const httpSchema = z.union([ z.literal('http'), z.literal('https') ]);
const turnSchema = z.union([ z.literal('turn'), z.literal('turns') ]);
const protocolSchema = z.union([ z.literal('tcp'), z.literal('udp') ]);

const ipString = z
	.string()
	.nullable()
	.transform((val) => val ?? '0.0.0.0')
	.refine((val) => net.isIP(val) !== 0, {
		message: 'Invalid IP address (must be IPv4 or IPv6)',
	});

export const AppConfigSchema = z.object({
	liveReload: z.boolean().optional(), // TODO add default true after other getConfig is replaced?
	prometheus: z.object({
		enabled: z.boolean().optional(),
		period: z.number().optional(),
		listener: z.array(z.object({
			ip: ipString,
			port: z.number().int()
				.positive(),
			protocol: httpSchema,
			cert: object({
				key: z.string(),
				cert: z.string()
			}).optional()
		})),
	}).optional(),
	version: z.string().optional(),
	listenPort: z.string().default('8334')
		.transform((val) => parseInt(val))
		.pipe(z.number().int()
			.positive()),
	listenHost: ipString,
	// Addresses (IP or CIDR) whose X-Forwarded-For is believed; see common/clientAddress.ts.
	trustedProxies: z.array(z.string()).optional(),
	tls: z.object({
		cert: z.string(),
		key: z.string()
	}).optional(),
	defaultRoomSettings: z.object({
		defaultRole: z.object({
			name: z.string(),
			description: z.string(),
			permissions: z.array(z.object({
				name: z.string()
			}))
		}).optional(),
		locked: z.boolean().optional(),
		maxActiveVideos: z.number().optional(),
		breakoutsEnabled: z.boolean().optional(),
		chatEnabled: z.boolean().optional(),
		filesharingEnabled: z.boolean().optional(),
		raiseHandEnabled: z.boolean().optional(),
		localRecordingEnabled: z.boolean().optional(),
		tracker: z.string().optional(),
		maxFileSize: z.number().int()
			.optional()
	}).optional(),
	managementService: z.object({
		host: z.string(),
		jwtPublicKeys: z.array(z.string())
	}).optional(),
	mediaNodes: z.array(z.object(
		{
			hostname: z.string(),
			port: z.number().int()
				.positive(),
			// Never empty: without a secret the room server would connect to a media node that
			// asks for none, and both would keep working with a media node open to anyone.
			secret: z.string().min(1, 'the secret of a media node must not be empty (MEDIA_SECRET)'),
			latitude: z.float64(),
			longitude: z.float64(),
			// TURN is optional: without turnHostname/turnports no ICE servers are sent to clients
			turnHostname: z.string().optional(),
			country: z.string().optional(),
			ca: z.string().optional(),
			rejectUnauthorized: z.boolean().optional(),
			turnports: z.array(z.object(
				{
					protocol: turnSchema,
					port: z.number().int()
						.positive(),
					transport: protocolSchema
				}
			)).default([])
		}
	)),
	countryToRegion: z.record(
		z.string().length(2)
			.toUpperCase(),
		z.union([ z.string(), z.array(z.string()) ])
	).optional(),
	defaultAllowedMediaNodeRegions: z.array(z.string()).optional(),
	maxBotJobsPerRoom: z.number().int()
		.min(1)
		.max(100)
		.optional(),
	botProviderPrivateHosts: z.array(z.string()).optional(),
	clientMonitoring: z.object({
		roomInfo: z.boolean().optional(),
		obfuscateRoomName: z.boolean().optional()
	}).optional(),
	suspiciousClients: z.object({
		file: z.string().min(1)
			.optional(),
		windowSeconds: z.number().int()
			.positive()
			.optional(),
		shortConnectionSeconds: z.number().int()
			.positive()
			.optional(),
		maxShortConnections: z.number().int()
			.positive()
			.optional(),
		maxLimitHits: z.number().int()
			.positive()
			.optional()
	}).optional()

});
export type AppConfigParsed = z.infer<typeof AppConfigSchema>;
