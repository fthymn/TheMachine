/**
 * The client package surface.
 *
 * A React Native or web app imports from here: the client, its error
 * type, and the full typed contract, so it never has to reach into the
 * server's internals.
 */
export { MachineClient, MachineApiError } from './machine.client';
export type {
  MachineClientOptions,
  EventSourceLike,
  EventSourceFactory,
} from './machine.client';
export * from '../contract/api.contract';
