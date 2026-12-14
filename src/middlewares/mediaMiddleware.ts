import { botProfile } from '../common/botProfile';
import { Logger, Middleware } from 'edumeet-common';
import { mayProduce, permittedProducer } from '../common/authorization';
import { thisSession } from '../common/checkSessionId';
import { createConsumer, createDataConsumer, OBSERVER_SAMPLES_LABEL } from '../common/consuming';
import { Peer, PeerContext } from '../Peer';
import Room from '../Room';
import { LayerWatcher } from '../common/layerWatcher';
import { LayerReporter } from '../common/layerReporter';
import { RtpEncodingParameters } from 'mediasoup/types';

const logger = new Logger('MediaMiddleware');

// Every producer is consumed by every other participant, so their number is bounded. Two
// per source leaves room for a device switch that opens the new track before closing the
// old one; extra videos are what a participant adds on purpose.
const MAX_PRODUCERS_PER_SOURCE = 2;
const MAX_EXTRA_PRODUCERS = 8;
const MAX_DATA_PRODUCERS = 8;

// Data producers being created right now, per peer: the map on the peer is only filled after
// the media node answers, so a burst of requests would all pass a check of its size alone.
const creatingData = new WeakMap<object, number>();

const producerLimit = (source: unknown): number =>
	(source === 'extravideo' || source === 'extraaudio' ? MAX_EXTRA_PRODUCERS : MAX_PRODUCERS_PER_SOURCE);

export const createMediaMiddleware = ({ room }: { room: Room; }): Middleware<PeerContext> => {
	logger.debug('createMediaMiddleware() [room: %s]', room.sessionId);

	const middleware: Middleware<PeerContext> = async (
		context,
		next
	) => {
		const {
			peer,
			message,
			response
		} = context;

		if (!thisSession(room, message))
			return next();

		// The peer-to-peer messages pass between two participants of the same session, never from
		// or to a bot, which only watches; whoever sends media must be allowed to share it. A
		// participant's browser may still offer a bot that has just joined a call of two, before
		// it leaves peer-to-peer for the bot: that is dropped without a word.
		const relayTarget = (peerId: string): Peer | undefined => {
			const remotePeer = room.peers.get(peerId);

			if (!remotePeer || !peer.sameSession(remotePeer))
				throw new Error(`peer with id "${peerId}" not found`);

			if (peer.headless)
				throw new Error('peer not authorized');

			if (remotePeer.headless) {
				logger.debug('peer-to-peer message to a bot dropped [method: %s, peerId: %s]', message.method, peer.id);

				return undefined;
			}

			return remotePeer;
		};

		switch (message.method) {
			case 'produce': {
				let { appData } = message.data;
				const { kind, rtpParameters } = message.data;

				permittedProducer(appData.source, kind, peer);

				if (!peer.producingTransport)
					throw new Error(`no producing transport for peer "${peer.id}"`);

				// Static screen content can stop producing frames for longer than the
				// RTP inactivity check allows, which would drop the stream score to 0.
				// mediasoup-client 3.25 no longer forwards the encoding dtx flag, so it
				// has to be set here instead of by the client.
				if (kind === 'video' && appData.source === 'screen') {
					rtpParameters.encodings?.forEach(
						(encoding: RtpEncodingParameters) => (encoding.dtx = true)
					);
				}

				const layerWatcher = kind === 'video' ? new LayerWatcher() : undefined;

				appData = { ...appData, peerId: peer.id, layerWatcher };

				const { producer, reused } = await peer.producingTransport.produceDeduped({ kind, rtpParameters, appData });

				// A permission taken away while the media node was creating the producer was not
				// there to close it: the producer was not in peer.producers yet.
				if (!reused && !mayProduce(peer, appData.source, kind)) {
					layerWatcher?.close();
					producer.close();

					throw new Error('peer not authorized');
				}

				// Checked after the dedupe, so a retried request still gets its producer back.
				if (!reused) {
					const sameSource = [ ...peer.producers.values() ].filter((p) => p.appData.source === appData.source);

					if (sameSource.length >= producerLimit(appData.source)) {
						layerWatcher?.close();
						producer.close();

						throw new Error(`too many producers for source "${appData.source}"`);
					}
				}

				// A retry shares the producer of the first call, which that call may have closed.
				if (reused && producer.closed) {
					layerWatcher?.close();

					throw new Error('producer closed');
				}

				response.id = producer.id;
				context.handled = true;

				// Retried produce (slow ack): the producer already exists and its consumer
				// fan-out / listeners were set up by the original call. Just return the id
				// and discard this call's unused LayerWatcher — re-running below would create
				// duplicate consumers (createConsumer is not idempotent) and listeners.
				if (reused) {
					layerWatcher?.close();

					break;
				}

				peer.producers.set(producer.id, producer);
				producer.once('close', () => {
					peer.producers.delete(producer.id);

					(producer.appData.layerWatcher as LayerWatcher)?.close();

					if (!producer.appData.remoteClosed) {
						peer.notify({
							method: 'producerClosed',
							data: { producerId: producer.id }
						});
					}
				});

				producer.on('score', (score) => peer.notify({
					method: 'producerScore',
					data: { producerId: producer.id, score }
				}));

				layerWatcher?.on('newLayer', (spatialLayer) => peer.notify({
					method: 'newProducerLayer',
					data: { producerId: producer.id, spatialLayer }
				}));

				// In parallel: one peer still waiting for its router must not hold back everyone after it.
				Promise.allSettled(room.getPeers(peer)
					.filter((consumerPeer) => consumerPeer.sameSession(peer))
					.map((consumerPeer) => createConsumer(consumerPeer, peer, producer)));

				break;
			}

			case 'closeProducer': {
				const { producerId } = message.data;
				const producer = peer.producers.get(producerId);

				if (!producer)
					throw new Error(`producer with id "${producerId}" not found`);

				producer.appData.remoteClosed = true;
				producer.close();
				context.handled = true;

				break;
			}

			case 'pauseProducer': {
				const { producerId } = message.data;
				const producer = peer.producers.get(producerId);

				if (!producer)
					throw new Error(`producer with id "${producerId}" not found`);

				await producer.pause();
				context.handled = true;

				break;
			}

			case 'resumeProducer': {
				const { producerId } = message.data;
				const producer = peer.producers.get(producerId);

				if (!producer)
					throw new Error(`producer with id "${producerId}" not found`);

				await producer.resume();
				(producer.appData.layerWatcher as LayerWatcher)?.resetLayers();

				context.handled = true;

				break;
			}

			case 'produceData': {
				let { appData } = message.data;

				const {
					sctpStreamParameters,
					label,
					protocol,
				} = message.data;

				if (!peer.producingTransport)
					throw new Error(`no producing transport for peer "${peer.id}"`);

				if (peer.headless && !botProfile.dataChannels.includes(label))
					throw new Error('a headless peer does not produce data');

				const inFlight = creatingData.get(peer) ?? 0;

				if (peer.dataProducers.size + inFlight >= MAX_DATA_PRODUCERS)
					throw new Error('too many data producers');

				appData = {
					...appData,
					peerId: peer.id,
				};

				creatingData.set(peer, inFlight + 1);

				let dataProducer;

				try {
					dataProducer = await peer.producingTransport.produceData({
						sctpStreamParameters,
						label,
						protocol,
						appData
					});
				} finally {
					creatingData.set(peer, (creatingData.get(peer) ?? 1) - 1);
				}

				peer.dataProducers.set(dataProducer.id, dataProducer);
				dataProducer.once('close', () => {
					peer.dataProducers.delete(dataProducer.id);

					if (!dataProducer.appData.remoteClosed) {
						peer.notify({
							method: 'dataProducerClosed',
							data: { dataProducerId: dataProducer.id }
						});
					}
				});

				response.id = dataProducer.id;
				context.handled = true;

				if (dataProducer.label === OBSERVER_SAMPLES_LABEL) break;

				Promise.allSettled(room.getPeers(peer)
					.filter((consumerPeer) => consumerPeer.sameSession(peer))
					.map((consumerPeer) => createDataConsumer(consumerPeer, peer, dataProducer)));

				break;
			}

			case 'closeDataProducer': {
				const { dataProducerId } = message.data;
				const dataProducer = peer.dataProducers.get(dataProducerId);

				if (!dataProducer)
					throw new Error(`dataProducer with id "${dataProducerId}" not found`);

				dataProducer.appData.remoteClosed = true;
				dataProducer.close();
				context.handled = true;

				break;
			}

			case 'pauseConsumer': {
				const { consumerId } = message.data;
				const consumer = peer.consumers.get(consumerId);

				if (!consumer)
					throw new Error(`consumer with id "${consumerId}" not found`);

				const layerReporter = consumer.appData.layerReporter as LayerReporter;

				await consumer.pause();
				layerReporter?.updateLayer(0);
				context.handled = true;

				break;
			}

			case 'resumeConsumer': {
				const { consumerId } = message.data;
				const consumer = peer.consumers.get(consumerId);

				if (!consumer)
					throw new Error(`consumer with id "${consumerId}" not found`);

				const layerReporter = consumer.appData.layerReporter as LayerReporter;

				await consumer.resume();
				layerReporter?.resetLayers();
				layerReporter?.updateLayer(consumer.preferredLayers.spatialLayer);
				context.handled = true;

				break;
			}

			case 'setConsumerPreferredLayers': {
				const { consumerId, spatialLayer, temporalLayer } = message.data;
				const consumer = peer.consumers.get(consumerId);

				if (!consumer)
					throw new Error(`consumer with id "${consumerId}" not found`);

				const layerReporter = consumer.appData.layerReporter as LayerReporter;

				await consumer.setPreferredLayers({ spatialLayer, temporalLayer });
				layerReporter?.updateLayer(spatialLayer);
				context.handled = true;

				break;
			}

			case 'setConsumerPriority': {
				const { consumerId, priority } = message.data;
				const consumer = peer.consumers.get(consumerId);

				if (!consumer)
					throw new Error(`consumer with id "${consumerId}" not found`);

				await consumer.setPriority(priority);
				context.handled = true;

				break;
			}

			case 'requestConsumerKeyFrame': {
				const { consumerId } = message.data;
				const consumer = peer.consumers.get(consumerId);

				if (!consumer)
					throw new Error(`consumer with id "${consumerId}" not found`);

				await consumer.requestKeyFrame();
				context.handled = true;

				break;
			}

			case 'peerLoad': {
				const { rtpCapabilities, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'peerLoad',
					data: { rtpCapabilities, peerId: peer.id }
				});

				context.handled = true;

				break;
			}

			case 'peerConnect': {
				const { dtlsParameters, iceParameters, peerId, direction } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'peerConnect',
					data: { dtlsParameters, iceParameters, peerId: peer.id, direction }
				});

				context.handled = true;

				break;
			}

			case 'candidate': {
				const { candidate, peerId, direction } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'candidate',
					data: { candidate, peerId: peer.id, direction }
				});

				context.handled = true;

				break;
			}

			case 'peerProduce': {
				const { id, kind, rtpParameters, appData, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				permittedProducer(appData.source, kind, peer);

				remotePeer.notify({
					method: 'peerProduce',
					data: { id, kind, rtpParameters, appData, peerId: peer.id }
				});

				context.handled = true;

				break;
			}

			case 'peerCloseProducer': {
				const { producerId, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'peerCloseProducer',
					data: { producerId }
				});

				context.handled = true;

				break;
			}

			case 'peerPauseProducer': {
				const { producerId, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'peerPauseProducer',
					data: { producerId }
				});

				context.handled = true;

				break;
			}

			case 'peerResumeProducer': {
				const { producerId, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'peerResumeProducer',
					data: { producerId }
				});

				context.handled = true;

				break;
			}

			case 'pausePeerConsumer': {
				const { consumerId, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'pausePeerConsumer',
					data: { consumerId }
				});

				context.handled = true;

				break;
			}

			case 'resumePeerConsumer': {
				const { consumerId, peerId } = message.data;
				const remotePeer = relayTarget(peerId);

				if (!remotePeer) {
					context.handled = true;

					break;
				}

				remotePeer.notify({
					method: 'resumePeerConsumer',
					data: { consumerId }
				});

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
