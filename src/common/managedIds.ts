// The management server's ids are bigint columns. On PostgreSQL the driver hands them out as
// strings ("7"), on MySQL and MariaDB as numbers (7). This server compares them with tokens
// and with each other as strings (see the Managed* types), so on MySQL owners, roles and
// groups never matched, and events never found their room. Data of the services that carry
// rooms, owners, roles and groups is brought into the PostgreSQL form when it arrives.

const isIdKey = (key: string): boolean => key === 'id' || /^[a-z][A-Za-z0-9]*Id$/.test(key);

/**
 * A copy of value in which every number under an `id` or `...Id` key, at any depth, is a
 * string. Everything else, null included, stays as it is.
 */
export const stringIds = <T>(value: T): T => {
	if (Array.isArray(value)) return value.map((item) => stringIds(item)) as unknown as T;
	if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;

	const out: Record<string, unknown> = {};

	for (const [ key, item ] of Object.entries(value as Record<string, unknown>))
		out[key] = typeof item === 'number' && isIdKey(key) ? String(item) : stringIds(item);

	return out as T;
};

/* eslint-disable no-unused-vars, @typescript-eslint/no-explicit-any */
type Listener = (...args: any[]) => void;

// The part of a Feathers client service this server uses for these services.
export interface ManagedDataService {
	find(...args: any[]): Promise<any>;
	get(...args: any[]): Promise<any>;
	on(event: string, listener: Listener): unknown;
}
/* eslint-enable no-unused-vars, @typescript-eslint/no-explicit-any */

/**
 * The service, with normalize applied to what find and get return and to every event a
 * listener receives. Applied where the service is taken from the client, so a listener added
 * later cannot miss it.
 */
export const withNormalizedData = <S extends ManagedDataService>(
	service: S,
	// eslint-disable-next-line no-unused-vars
	normalize: (data: unknown) => unknown
): S => {
	const wrapped = Object.create(service) as S;

	wrapped.find = async (...args: unknown[]) => normalize(await service.find(...args));
	wrapped.get = async (...args: unknown[]) => normalize(await service.get(...args));
	wrapped.on = (event: string, listener: Listener) => {
		service.on(event, (data: unknown, ...rest: unknown[]) => listener(normalize(data), ...rest));

		return wrapped;
	};

	return wrapped;
};

/**
 * The service, with ids in string form in what find and get return and in every event a
 * listener receives. A removal event with number ids would no longer match an entry loaded
 * with string ids, and a deleted owner or role would keep its rights.
 */
export const withStringIds = <S extends ManagedDataService>(service: S): S =>
	withNormalizedData(service, stringIds);
