import { CONTENT_TYPE, WIRE_FORMAT, isCommit, isGroupInfo, readMlsHeader } from '../../../src/mls/mlsHeader';
import { mls } from './fixtures';

test('A GroupInfo is read as one, with its group and epoch', () => {
	expect(readMlsHeader(mls.gi0)).toEqual({ wireFormat: WIRE_FORMAT.groupInfo, groupId: mls.groupId, epoch: 0 });
	expect(readMlsHeader(mls.gi2)).toEqual({ wireFormat: WIRE_FORMAT.groupInfo, groupId: mls.groupId, epoch: 2 });
	expect(readMlsHeader(mls.otherGi0)).toMatchObject({ groupId: mls.otherGroupId, epoch: 0 });
	expect(isGroupInfo(readMlsHeader(mls.gi1))).toBe(true);
	expect(isCommit(readMlsHeader(mls.gi1))).toBe(false);
});

test('A commit is read as one, whether a newcomer sent it in the clear or a member encrypted it', () => {
	expect(readMlsHeader(mls.externalCommit0)).toEqual({
		wireFormat: WIRE_FORMAT.publicMessage, groupId: mls.groupId, epoch: 0, contentType: CONTENT_TYPE.commit,
	});
	expect(readMlsHeader(mls.removalCommit1)).toEqual({
		wireFormat: WIRE_FORMAT.privateMessage, groupId: mls.groupId, epoch: 1, contentType: CONTENT_TYPE.commit,
	});
	expect(isCommit(readMlsHeader(mls.externalCommit0))).toBe(true);
	expect(isCommit(readMlsHeader(mls.removalCommit1))).toBe(true);
});

test('A proposal or an application message is not a commit', () => {
	expect(readMlsHeader(mls.proposalPrivate1)).toMatchObject({ epoch: 1, contentType: CONTENT_TYPE.proposal });
	expect(readMlsHeader(mls.proposalPublic1)).toMatchObject({ epoch: 1, contentType: CONTENT_TYPE.proposal });
	expect(readMlsHeader(mls.application1)).toMatchObject({ epoch: 1, contentType: CONTENT_TYPE.application });

	for (const message of [ mls.proposalPrivate1, mls.proposalPublic1, mls.application1 ])
		expect(isCommit(readMlsHeader(message))).toBe(false);
});

test('Anything that is no MLS message, or is cut short, has no header', () => {
	for (const junk of [ '', 'gi0', 'not base64 at all!', Buffer.from('hello world').toString('base64'), mls.gi0.slice(0, 12) ])
		expect(readMlsHeader(junk)).toBeUndefined();

	expect(isCommit(undefined)).toBe(false);
	expect(isGroupInfo(undefined)).toBe(false);
});

test('Base64 a browser would refuse is no header, even where Node could decode it', () => {
	expect(readMlsHeader(mls.gi0)).toBeDefined();
	expect(readMlsHeader(`${mls.gi0}!!`)).toBeUndefined();
	expect(readMlsHeader(`${mls.gi0}=junk`)).toBeUndefined();
	expect(readMlsHeader(`${mls.gi0.slice(0, 40)} ${mls.gi0.slice(40)}`)).toBeUndefined();
	expect(readMlsHeader(mls.gi0.slice(0, -1))).toBeUndefined();
});
