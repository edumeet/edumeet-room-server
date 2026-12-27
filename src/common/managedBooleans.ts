// The management server's boolean columns come out as true/false on PostgreSQL and as 1/0 on
// MySQL and MariaDB. This server checks a room's flags as truthy, but hands them on to the
// client, which shows features with `flag && ...`: there a 0 is rendered as the text "0".
// Rooms are brought into the PostgreSQL form when they arrive.

// The boolean columns of the management server's rooms table. A new boolean column there has to be
// added here, or it reaches the client as 1/0 on MySQL/MariaDB.
export const roomBooleanKeys: ReadonlySet<string> = new Set([
	'locked',
	'breakoutsEnabled',
	'chatEnabled',
	'raiseHandEnabled',
	'reactionsEnabled',
	'filesharingEnabled',
	'localRecordingEnabled',
	'meetingsOnly',
	'attendanceEnabled',
	'endToEndEncryption',
	'simulcast',
	'autoGainControl',
	'echoCancellation',
	'noiseSuppression',
	'opusStereo',
	'opusDtx',
	'opusFec',
	'screenSharingSimulcast'
]);

/**
 * A copy of value in which every 0 or 1 under a key of a room's boolean column, at any depth,
 * is false or true. Everything else, null included (a setting left unset), stays as it is.
 */
export const roomBooleans = <T>(value: T): T => {
	if (Array.isArray(value)) return value.map((item) => roomBooleans(item)) as unknown as T;
	if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;

	const out: Record<string, unknown> = {};

	for (const [ key, item ] of Object.entries(value as Record<string, unknown>))
		out[key] = (item === 0 || item === 1) && roomBooleanKeys.has(key) ? item === 1 : roomBooleans(item);

	return out as T;
};
