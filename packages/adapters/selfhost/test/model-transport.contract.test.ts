import { describeModelTransportContract } from '@secondloop/adapter-tests';
import {
  clearModelTransportLatches,
  createModelTransport,
} from '../src/model-transport.js';

/**
 * The three-protocol transport contract, run against the real AI SDK and real loopback mock
 * upstreams (the suite starts them). Nothing here stubs the SDK: the request bytes asserted are
 * the bytes the provider factories actually produce.
 */
describeModelTransportContract('selfhost AI SDK transport', () => {
  const transport = createModelTransport({ retryDelayMs: 0 });
  return {
    stream: (target, secret, req) => transport.stream(target, secret, req),
    generateImage: (target, secret, req) => transport.generateImage(target, secret, req),
    listModels: (target, secret, baseUrl) => transport.listModels(target, secret, baseUrl),
    clearLatches: clearModelTransportLatches,
  };
});