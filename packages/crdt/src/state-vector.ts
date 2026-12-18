/**
 * Per-client count of integrated characters, i.e. the NEXT clock expected from each client.
 * Two replicas with equal state vectors hold exactly the same set of characters.
 */
export type StateVector = Map<number, number>;
