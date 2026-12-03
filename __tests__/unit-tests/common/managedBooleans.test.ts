import { roomBooleans, roomBooleanKeys } from '../../../src/common/managedBooleans';

describe('roomBooleans()', () => {
	test('turns the 1/0 of MySQL into the true/false of PostgreSQL for every boolean column of a room', () => {
		const mysqlRoom = Object.fromEntries([ ...roomBooleanKeys ].map((key, i) => [ key, i % 2 ]));
		const postgresRoom = Object.fromEntries([ ...roomBooleanKeys ].map((key, i) => [ key, i % 2 === 1 ]));

		expect(roomBooleans(mysqlRoom)).toEqual(postgresRoom);
		expect(roomBooleans(postgresRoom)).toEqual(postgresRoom);
	});

	test('reaches rooms in a page of results and in arrays', () => {
		expect(roomBooleans({ total: 1, data: [ { id: '1', chatEnabled: 0, locked: 1 } ] }))
			.toEqual({ total: 1, data: [ { id: '1', chatEnabled: false, locked: true } ] });
		expect(roomBooleans([ { chatEnabled: 1 } ])).toEqual([ { chatEnabled: true } ]);
	});

	test('leaves an unset setting unset, and other keys and values alone', () => {
		const room = {
			id: 1,
			maxActiveVideos: 1,
			videoFramerate: 0,
			endToEndEncryption: null,
			simulcast: undefined,
			chatEnabled: 2,
			name: 'locked',
			owners: [ { id: 2, roomId: 1, userId: 1 } ]
		};

		expect(roomBooleans(room)).toEqual(room);
		expect(roomBooleans(null)).toBeNull();
		expect(roomBooleans(undefined)).toBeUndefined();
	});

	test('does not change what it is given', () => {
		const room = { chatEnabled: 0 };

		roomBooleans(room);
		expect(room).toEqual({ chatEnabled: 0 });
	});
});
