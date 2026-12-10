import { Logger, Middleware } from 'edumeet-common';
import { PeerContext } from '../Peer';
import Room from '../Room';
import { CommitResult, MlsGroup } from '../mls/MlsGroup';
import { isCommit, isGroupInfo, readMlsHeader } from '../mls/mlsHeader';
import { addressOf, limitHit } from '../common/suspiciousClients';

const logger = new Logger('MlsMiddleware');

const MAX_MESSAGE_LENGTH = 1024 * 1024;
const MAX_SMALL_MESSAGE_LENGTH = 64 * 1024;
const BUSY_RETRY_MS = 5_000;

// The client sends these only in a room with end-to-end encryption on, which the room tells it.
// In any other room they would only be relayed to the others and kept for recovery.
const MLS_METHODS = new Set([ 'mlsJoin', 'mlsEpoch', 'mlsGroupInfo', 'mlsCommit', 'mlsReject', 'mlsKeyPackage', 'mlsKeyPackages', 'mlsProposal' ]);

type PeerLike = PeerContext['peer'];

const isMlsMessage = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= MAX_MESSAGE_LENGTH;
const isSmallMlsMessage = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= MAX_SMALL_MESSAGE_LENGTH;
const isEpoch = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
// A Welcome goes to the members a commit adds; no room has more at once. The welcome is sent
// once per listed peer, so without a limit one request could make the server send gigabytes.
const MAX_WELCOME_TO = 64;

const isPeerIdList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.length <= MAX_WELCOME_TO && value.every((id) => typeof id === 'string');

// The MLS delivery service. The server stores GroupInfo and KeyPackage bytes, orders commits by
// epoch, and relays commits, Welcomes and proposals with the sender id stamped by the server. Of a
// commit and a GroupInfo it reads the public header, to take only a commit of the group at the
// epoch it names together with the GroupInfo of the epoch it creates; the content stays opaque.
// The server is trusted for membership, not for secrecy.
export const createMlsMiddleware = ({ room }: { room: Room; }): Middleware<PeerContext> => {
	logger.debug('createMlsMiddleware() [room: %s]', room.sessionId);

	const group = new MlsGroup();
	const watched = new WeakSet<PeerLike>();

	room.once('close', () => group.reset());
	// The room cleared its content because its last participant left; the next meeting in it
	// starts a new group instead of inheriting the old members.
	room.on('contentCleared', () => group.reset());

	const watch = (peer: PeerLike): void => {
		if (watched.has(peer)) return;

		watched.add(peer);
		peer.once('close', () => group.removePeer(peer.id));
	};

	const middleware: Middleware<PeerContext> = async (context, next) => {
		const { peer, message } = context;
		const data = message.data ?? {};

		if (MLS_METHODS.has(message.method) && !room.endToEndEncryption) throw new Error('end-to-end encryption is off');

		switch (message.method) {
			case 'mlsJoin': {
				// The answer to a joiner is the stored GroupInfo, up to a megabyte. A peer that
				// asks for it too often is told to wait, as when another joiner is at work,
				// before the group notes anything about it. Not reported: a client that is told
				// to wait asks again, and the answer costs nothing.
				const length = group.joinAnswerLength(peer.id);

				if (length > 0 && !peer.mlsJoins.take()) {
					context.response = { role: 'wait', retryAfterMs: BUSY_RETRY_MS };
					context.handled = true;

					break;
				}

				watch(peer);

				context.response = group.join(peer.id);
				context.handled = true;

				break;
			}

			case 'mlsEpoch': {
				context.response = { epoch: group.epoch ?? -1 };
				context.handled = true;

				break;
			}

			case 'mlsGroupInfo': {
				const { epoch, groupInfo } = data;

				if (!isEpoch(epoch) || !isMlsMessage(groupInfo)) throw new Error('invalid group info');

				watch(peer);

				const header = readMlsHeader(groupInfo);
				const accepted = isGroupInfo(header) && header.epoch === epoch && group.publish(peer.id, epoch, groupInfo, header.groupId);

				context.response = { accepted, epoch: group.epoch ?? -1 };
				context.handled = true;

				break;
			}

			case 'mlsCommit': {
				const { epoch, commit, groupInfo, welcome, welcomeTo } = data;

				if (!isEpoch(epoch) || !isMlsMessage(commit) || !isMlsMessage(groupInfo)) throw new Error('invalid commit');
				if (welcome !== undefined && (!isMlsMessage(welcome) || !isPeerIdList(welcomeTo))) throw new Error('invalid welcome');

				watch(peer);

				let result: CommitResult | undefined = group.commitRefusal(peer.id, epoch);

				if (!result) {
					const commitHeader = readMlsHeader(commit);
					const groupInfoHeader = readMlsHeader(groupInfo);

					if (isCommit(commitHeader) && isGroupInfo(groupInfoHeader) && commitHeader.epoch === epoch &&
						groupInfoHeader.epoch === epoch + 1 && groupInfoHeader.groupId === commitHeader.groupId) {
						result = group.commit(peer.id, epoch, groupInfo, Date.now(), commitHeader.groupId);
					} else {
						logger.debug('mlsCommit refused, not a commit with the GroupInfo it creates [peerId: %s, epoch: %s]', peer.id, epoch);

						result = { accepted: false, epoch: group.epoch ?? -1 };
					}
				}

				if (result.accepted) {
					room.notifyPeers('mlsCommit', { fromPeerId: peer.id, epoch: result.epoch, seq: group.lastCommitSeq, commit }, peer);

					if (welcome) {
						for (const id of new Set(welcomeTo as string[])) {
							room.getPeerById(id)?.notify({
								method: 'mlsWelcome',
								data: { fromPeerId: peer.id, epoch: result.epoch, welcome },
							});
						}
					}
				}

				context.response = result;
				context.handled = true;

				break;
			}

			case 'mlsReject': {
				const { seq } = data;

				if (!isEpoch(seq)) throw new Error('invalid reject');

				const result = group.reject(peer.id, seq);

				if (result.rolledBack) room.notifyPeers('mlsRollback', { epoch: result.epoch }, peer);

				context.response = result;
				context.handled = true;

				break;
			}

			case 'mlsKeyPackage': {
				const { keyPackage } = data;

				if (!isSmallMlsMessage(keyPackage)) throw new Error('invalid key package');

				watch(peer);
				group.storeKeyPackage(peer.id, keyPackage);

				context.handled = true;

				break;
			}

			case 'mlsKeyPackages': {
				// Every peer's key package, up to 64 kB each.
				if (!peer.mlsKeyPackageRequests.take()) {
					limitHit(addressOf(peer));

					throw new Error('Too many requests');
				}

				context.response = { keyPackages: group.keyPackages() };
				context.handled = true;

				break;
			}

			case 'mlsProposal': {
				const { proposal, toPeerId } = data;

				if (!isSmallMlsMessage(proposal)) throw new Error('invalid proposal');

				// Passed on to everyone; the client does not send proposals.
				if (!peer.mlsProposals.take()) {
					limitHit(addressOf(peer));

					throw new Error('Too many requests');
				}
				if (toPeerId !== undefined && typeof toPeerId !== 'string') throw new Error('invalid proposal target');

				const relayed = { fromPeerId: peer.id, proposal };

				if (toPeerId !== undefined)
					room.getPeerById(toPeerId)?.notify({ method: 'mlsProposal', data: relayed });
				else
					room.notifyPeers('mlsProposal', relayed, peer);

				context.handled = true;

				break;
			}

			default: {
				break;
			}
		}

		return next();
	};

	return middleware;
};
