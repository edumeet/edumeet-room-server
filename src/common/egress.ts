import dns from 'dns';
import { BlockList, isIP, LookupFunction } from 'net';

// The room server calls addresses a tenant admin chose (bot providers). It must not be made to
// call its own host and networks: databases, cloud metadata, other containers. The same list as
// the management server's for the identity providers.

// Two lists: a BlockList also checks an IPv4 address against its IPv6 rules, as ::ffff:a.b.c.d,
// so the IPv4-mapped rule below would match every IPv4 address.
const ownIpv4 = new BlockList();
const ownIpv6 = new BlockList();

for (const [ network, prefix ] of [
	[ '0.0.0.0', 8 ], [ '10.0.0.0', 8 ], [ '100.64.0.0', 10 ], [ '127.0.0.0', 8 ], [ '169.254.0.0', 16 ],
	[ '172.16.0.0', 12 ], [ '192.0.0.0', 24 ], [ '192.168.0.0', 16 ], [ '198.18.0.0', 15 ], [ '224.0.0.0', 3 ]
] as const) ownIpv4.addSubnet(network, prefix, 'ipv4');

// IPv4-mapped, NAT64 and 6to4 addresses can carry any IPv4 address, so they are refused too.
for (const [ network, prefix ] of [
	[ '::', 96 ], [ '::ffff:0:0', 96 ], [ '64:ff9b::', 96 ], [ '100::', 64 ], [ '2002::', 16 ],
	[ 'fc00::', 7 ], [ 'fe80::', 10 ], [ 'ff00::', 8 ]
] as const) ownIpv6.addSubnet(network, prefix, 'ipv6');

export const isOwnNetworkAddress = (address: string): boolean => {
	const family = isIP(address);

	if (family === 4) return ownIpv4.check(address, 'ipv4');
	if (family === 6) return ownIpv6.check(address, 'ipv6');

	return true;
};

export const bareHost = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase();

/**
 * A dns.lookup for net, tls and https that never returns an address of the server's own
 * networks. The connection goes to the address this returns, so a name cannot resolve to a
 * public address for a check and to a private one for the connection. Node does not call it
 * for an IP address; check those with isOwnNetworkAddress.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
	dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
		if (err) return callback(err, '', 0);

		const usable = addresses.filter((a) => !isOwnNetworkAddress(a.address));

		if (usable.length === 0) {
			const refused: NodeJS.ErrnoException & { ownNetwork?: boolean } = new Error(`${hostname} resolves only to private or local addresses`);

			refused.code = 'ENOTFOUND';
			refused.ownNetwork = true;

			return callback(refused, '', 0);
		}

		if (options.all) return callback(null, usable);

		callback(null, usable[0].address, usable[0].family);
	});
};
