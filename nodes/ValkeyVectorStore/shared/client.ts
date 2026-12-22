import { GlideClient, GlideClusterClient, InfoOptions } from '@valkey/valkey-glide';

import type { ValkeyCredentials } from './config';
import { CLUSTER_MODE_ERROR, STANDALONE_MODE_ERROR, ValkeyUserError } from './errors';

/** Fail fast instead of hanging, e.g. when TLS is required but disabled. */
export const CONNECTION_TIMEOUT_MS = 5000;
export const REQUEST_TIMEOUT_MS = 10000;

/** A connected client of either topology. */
export type ValkeyClient = GlideClient | GlideClusterClient;

/** Minimal surface of a connected client, so tests can supply a fake. */
export interface ClientFactory {
	(credentials: ValkeyCredentials): Promise<ValkeyClient>;
}

export const connectGlide: ClientFactory = async (credentials) => {
	const base = {
		addresses: [{ host: credentials.host, port: credentials.port }],
		useTLS: credentials.tls,
		credentials: credentials.password
			? { username: credentials.username, password: credentials.password }
			: undefined,
		requestTimeout: REQUEST_TIMEOUT_MS,
		advancedConfiguration: { connectionTimeout: CONNECTION_TIMEOUT_MS },
	};
	// A Valkey cluster has no logical databases, so databaseId is omitted.
	return credentials.cluster
		? await GlideClusterClient.createClient(base)
		: await GlideClient.createClient({ ...base, databaseId: credentials.database });
};

/** Returns true when an `INFO cluster` reply reports cluster mode enabled. */
export function isClusterEnabled(infoReply: string): boolean {
	return /^cluster_enabled:1\s*$/m.test(infoReply);
}

/**
 * Connects to a Valkey server with the client the credential selects, and
 * rejects a topology mismatch: a standalone credential pointed at a cluster,
 * or a cluster credential pointed at a standalone server. The standalone
 * mismatch is reported in two places: when the cluster client connects but
 * INFO says standalone, and when the cluster client cannot connect at all (see
 * `probeStandalone`). The caller owns the returned client and must close it.
 */
export async function createValkeyClient(
	credentials: ValkeyCredentials,
	connect: ClientFactory = connectGlide,
): Promise<ValkeyClient> {
	let client: ValkeyClient;
	try {
		client = await connect(credentials);
	} catch (error) {
		if (credentials.cluster && isClusterConnectFailure(error))
			await probeStandalone(credentials, connect, error as Error);
		throw error;
	}
	try {
		const info = await client.info([InfoOptions.Cluster]);
		const serverIsCluster = isClusterEnabled(infoText(info));
		if (serverIsCluster && !credentials.cluster)
			throw new ValkeyUserError(CLUSTER_MODE_ERROR, 'cluster-mode');
		if (!serverIsCluster && credentials.cluster)
			throw new ValkeyUserError(STANDALONE_MODE_ERROR, 'cluster-mode');
		return client;
	} catch (error) {
		client.close();
		throw error;
	}
}

/**
 * True for the errors Glide raises when a cluster client meets a standalone
 * server: "No topology views found" (Valkey 8.1) or a bare "Timeout" (9.1).
 * "Timeout" also occurs for real network faults, so callers must confirm.
 */
function isClusterConnectFailure(error: unknown): boolean {
	return error instanceof Error && /No topology views found|Timeout/i.test(error.message);
}

/**
 * Confirms a failed cluster connect by connecting to the same server as
 * standalone. Throws the standalone-mode error only when that server reports
 * cluster_enabled:0. In every other case it returns, and the caller rethrows
 * the original error, so the probe's own errors never reach the user.
 */
async function probeStandalone(
	credentials: ValkeyCredentials,
	connect: ClientFactory,
	original: Error,
): Promise<void> {
	let probe: ValkeyClient;
	try {
		probe = await connect({ ...credentials, cluster: false });
	} catch {
		return;
	}
	let standalone = false;
	try {
		const info = await probe.info([InfoOptions.Cluster]);
		standalone = !isClusterEnabled(infoText(info));
	} catch {
		return;
	} finally {
		probe.close();
	}
	if (standalone) {
		const mismatch = new ValkeyUserError(STANDALONE_MODE_ERROR, 'cluster-mode');
		mismatch.cause = original;
		throw mismatch;
	}
}

/**
 * A standalone INFO reply is a string; a cluster client returns a per-node
 * record of replies, any of which reports the cluster state. Joins them so the
 * single `cluster_enabled:` check works for both.
 */
function infoText(info: string | Record<string, string>): string {
	return typeof info === 'string' ? info : Object.values(info).join('\n');
}
