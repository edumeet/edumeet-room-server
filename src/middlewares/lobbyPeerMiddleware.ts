import { Logger, Middleware } from 'edumeet-common';
import { thisSession } from '../common/checkSessionId';
import { PeerContext } from '../Peer';
import Room from '../Room';
import { verifyPeer } from '../common/token';
import { Permission, refreshPeerGroups, updatePeerPermissions } from '../common/authorization';
import { displayNameText, isValidPicture } from '../common/textValidation';
import { takePresenceChange } from './peerMiddleware';

const logger = new Logger('LobbyPeerMiddleware');

export const createLobbyPeerMiddleware = ({ room }: { room: Room; }): Middleware<PeerContext> => {
	logger.debug('createLobbyPeerMiddleware() [room: %s]', room.sessionId);

	const middleware: Middleware<PeerContext> = async (
		context,
		next
	) => {
		const {
			peer,
			message,
		} = context;

		if (!thisSession(room, message))
			return next();
		
		switch (message.method) {
			case 'changeDisplayName': {
				const displayName = displayNameText(message.data.displayName);

				if (displayName === undefined)
					throw new Error('invalid display name');

				takePresenceChange(peer);

				peer.displayName = displayName;
				room.notifyPeersWithPermission('lobby:changeDisplayName', {
					peerId: peer.id,
					displayName
				}, Permission.PROMOTE_PEER, peer);

				context.handled = true;

				break;
			}

			case 'changePicture': {
				const { picture } = message.data;

				if (!isValidPicture(picture))
					throw new Error('invalid picture');

				takePresenceChange(peer);

				peer.picture = picture;
				room.notifyPeersWithPermission('lobby:changePicture', {
					peerId: peer.id,
					picture
				}, Permission.PROMOTE_PEER, peer);

				context.handled = true;

				break;
			}

			case 'updateToken': {
				const { token } = message.data;
				const managedId = token ? verifyPeer(token, room.tenantId) : undefined;

				// A renewed token of the same user changes nothing.
				if (managedId !== peer.managedId) {
					peer.setManagedId(managedId);
					peer.groupIds = [];

					updatePeerPermissions(room, peer, true);

					// Read in the background: the client gives up on a request after 3 seconds.
					refreshPeerGroups(room, peer, true);
				}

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