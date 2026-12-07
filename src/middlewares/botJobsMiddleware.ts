import { Logger, Middleware } from 'edumeet-common';
import { PeerContext } from '../Peer';
import { Permission } from '../common/authorization';
import { asBotType, asJobId } from '../common/botProfile';
import Room from '../Room';
import { BotJobLimitError } from '../BotJobs';

const logger = new Logger('BotJobsMiddleware');

// Two callers share this middleware and never the same methods: a moderator starts
// and stops jobs, and the bot that runs them reports how they are doing. A job runs in
// the session the moderator is in when starting it, so no session id is read from
// the message. The moderator has to be signed in: the recording is delivered to
// people by their accounts, and somebody accountable must be behind it. The room
// has to be a managed one: in a room nobody has claimed, the first person in is a
// moderator, and nobody owns what is recorded.
export const createBotJobsMiddleware = ({ room }: { room: Room; }): Middleware<PeerContext> => {
	logger.debug('createBotJobsMiddleware() [room: %s]', room.sessionId);

	const middleware: Middleware<PeerContext> = async (
		context,
		next
	) => {
		const {
			peer,
			message,
			response,
		} = context;

		switch (message.method) {
			case 'moderator:startBotJob': {
				if (peer.headless || !peer.managedId || !peer.hasPermission(Permission.MODERATE_ROOM))
					throw new Error('peer not authorized');
				if (!room.managedId) throw new Error('room not managed');

				const type = asBotType(message.data?.type);
				const providerId = message.data?.providerId == null ? undefined : Number(message.data.providerId);

				if (!type) throw new Error('unknown bot job type');

				try {
					response.jobId = room.botJobs.start(peer, type, providerId);
				} catch (error) {
					if (!(error instanceof BotJobLimitError)) throw error;

					response.refused = 'tooManyBotJobs';
					response.limit = error.limit;
				}
				context.handled = true;

				break;
			}

			case 'moderator:stopBotJob': {
				if (peer.headless || !peer.managedId || !peer.hasPermission(Permission.MODERATE_ROOM))
					throw new Error('peer not authorized');

				const jobId = asJobId(message.data?.jobId);

				if (!jobId) throw new Error('no such bot job');

				room.botJobs.stop(jobId);
				context.handled = true;

				break;
			}

			case 'botStatus': {
				if (!peer.headless) break;

				// Every bot page reports itself running. One that runs no jobs here is heard and
				// ignored, rather than filling the log with a report nobody handles.
				if (peer.botId) room.botJobs.status(peer, message.data?.state, message.data?.reason, message.data?.type);
				context.handled = true;

				break;
			}

			case 'botSpeaker': {
				if (!peer.headless) break;

				if (peer.botId) room.botJobs.speaker(peer, message.data?.peerId);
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
