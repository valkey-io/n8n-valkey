import { GlideClient } from '@valkey/valkey-glide';

import {
	connectGlide,
	createValkeyClient,
	isClusterEnabled,
} from '../nodes/ValkeyVectorStore/shared/client';
import { parseCredentials } from '../nodes/ValkeyVectorStore/shared/config';
import {
	CLUSTER_MODE_ERROR,
	STANDALONE_MODE_ERROR,
	ValkeyUserError,
} from '../nodes/ValkeyVectorStore/shared/errors';

function fakeClient(infoReply: string | Error) {
	return {
		info: jest.fn(async () => {
			if (infoReply instanceof Error) throw infoReply;
			return infoReply;
		}),
		close: jest.fn(),
	};
}

describe('isClusterEnabled', () => {
	it('detects cluster_enabled:1', () => {
		expect(isClusterEnabled('# Cluster\r\ncluster_enabled:1\r\n')).toBe(true);
		expect(isClusterEnabled('# Cluster\r\ncluster_enabled:0\r\n')).toBe(false);
	});
});

describe('connectGlide', () => {
	let createClient: jest.SpyInstance;

	beforeEach(() => {
		createClient = jest
			.spyOn(GlideClient, 'createClient')
			.mockResolvedValue({ close: jest.fn() } as never);
	});

	afterEach(() => createClient.mockRestore());

	it('passes every credential field and both timeouts to Glide', async () => {
		await connectGlide(
			parseCredentials({
				host: 'cache.example.com',
				port: 6380,
				username: 'app',
				password: 'secret',
				tls: true,
				database: 3,
			}),
		);
		expect(createClient).toHaveBeenCalledTimes(1);
		expect(createClient).toHaveBeenCalledWith({
			addresses: [{ host: 'cache.example.com', port: 6380 }],
			useTLS: true,
			credentials: { username: 'app', password: 'secret' },
			databaseId: 3,
			// A TLS-only server reached without TLS never answers; these bound the wait.
			requestTimeout: 10000,
			advancedConfiguration: { connectionTimeout: 5000 },
		});
	});

	it('sends no credentials for an empty password string', async () => {
		// parseCredentials turns '' into undefined; connectGlide must not rely on it.
		await connectGlide({
			host: 'localhost',
			port: 6379,
			tls: false,
			database: 0,
			password: '',
			cluster: false,
		});
		expect(createClient).toHaveBeenCalledWith(expect.objectContaining({ credentials: undefined }));
	});
});

describe('createValkeyClient', () => {
	const credentials = parseCredentials({ host: 'h' });

	it('returns a standalone client', async () => {
		const client = fakeClient('cluster_enabled:0\r\n');
		const result = await createValkeyClient(credentials, async () => client as never);
		expect(result).toBe(client);
		expect(client.close).not.toHaveBeenCalled();
	});

	it('rejects cluster mode and closes the client', async () => {
		const client = fakeClient('cluster_enabled:1\r\n');
		await expect(createValkeyClient(credentials, async () => client as never)).rejects.toThrow(
			CLUSTER_MODE_ERROR,
		);
		expect(client.close).toHaveBeenCalled();
	});

	it('passes other errors through and closes the client', async () => {
		const client = fakeClient(new Error('NOAUTH Authentication required.'));
		await expect(createValkeyClient(credentials, async () => client as never)).rejects.toThrow(
			'NOAUTH',
		);
		expect(client.close).toHaveBeenCalled();
	});

	it('returns a cluster client when the credential is in cluster mode', async () => {
		const clusterCreds = parseCredentials({ host: 'h', cluster: true });
		const client = fakeClient('cluster_enabled:1\r\n');
		const result = await createValkeyClient(clusterCreds, async () => client as never);
		expect(result).toBe(client);
		expect(client.close).not.toHaveBeenCalled();
	});

	it('rejects a cluster credential against a standalone server and closes the client', async () => {
		const clusterCreds = parseCredentials({ host: 'h', cluster: true });
		const client = fakeClient('cluster_enabled:0\r\n');
		await expect(createValkeyClient(clusterCreds, async () => client as never)).rejects.toThrow(
			STANDALONE_MODE_ERROR,
		);
		expect(client.close).toHaveBeenCalled();
	});

	it('reads cluster mode from a per-node INFO record', async () => {
		const clusterCreds = parseCredentials({ host: 'h', cluster: true });
		// A cluster client returns INFO as a per-node record, not a string.
		const client = {
			info: jest.fn(async () => ({
				'10.0.0.1:6379': '# Cluster\r\ncluster_enabled:1\r\n',
				'10.0.0.2:6379': '# Cluster\r\ncluster_enabled:1\r\n',
			})),
			close: jest.fn(),
		};
		const result = await createValkeyClient(clusterCreds, async () => client as never);
		expect(result).toBe(client);
		expect(client.close).not.toHaveBeenCalled();
	});

	describe('failed cluster connect', () => {
		const clusterCreds = parseCredentials({ host: 'h', cluster: true });
		const standaloneCreds = parseCredentials({ host: 'h' });

		/** Factory that fails for cluster credentials and serves `probe` otherwise. */
		function factory(clusterError: Error, probe: Error | ReturnType<typeof fakeClient>) {
			return jest.fn(async (creds: { cluster: boolean }) => {
				if (creds.cluster) throw clusterError;
				if (probe instanceof Error) throw probe;
				return probe as never;
			});
		}

		it.each(['Connection error: Cluster(No topology views found- ResponseError)', 'Timeout'])(
			'maps "%s" to the standalone error when the probe confirms',
			async (message) => {
				const original = new Error(message);
				const probe = fakeClient('cluster_enabled:0\r\n');
				const error = await createValkeyClient(clusterCreds, factory(original, probe)).catch(
					(e) => e,
				);
				expect(error).toBeInstanceOf(ValkeyUserError);
				expect(error.code).toBe('cluster-mode');
				expect(error.message).toBe(STANDALONE_MODE_ERROR);
				expect(error.cause).toBe(original);
				expect(probe.close).toHaveBeenCalledTimes(1);
			},
		);

		it('rethrows the original error when the probe cannot connect', async () => {
			const original = new Error('Timeout');
			await expect(
				createValkeyClient(clusterCreds, factory(original, new Error('probe failed'))),
			).rejects.toBe(original);
		});

		it('rethrows the original error when the probe reports a cluster', async () => {
			const original = new Error('Timeout');
			const probe = fakeClient('cluster_enabled:1\r\n');
			await expect(createValkeyClient(clusterCreds, factory(original, probe))).rejects.toBe(
				original,
			);
			expect(probe.close).toHaveBeenCalledTimes(1);
		});

		it('rethrows the original error when the probe INFO fails', async () => {
			const original = new Error('Timeout');
			const probe = fakeClient(new Error('NOPERM this user has no permissions'));
			await expect(createValkeyClient(clusterCreds, factory(original, probe))).rejects.toBe(
				original,
			);
			expect(probe.close).toHaveBeenCalledTimes(1);
		});

		it.each([
			'Password authentication failed',
			'getaddrinfo ENOTFOUND h',
			'connect ECONNREFUSED 127.0.0.1:6379',
		])('passes "%s" through without a probe', async (message) => {
			const original = new Error(message);
			const connect = factory(original, fakeClient('cluster_enabled:0\r\n'));
			await expect(createValkeyClient(clusterCreds, connect)).rejects.toBe(original);
			expect(connect).toHaveBeenCalledTimes(1);
		});

		it('does not probe a standalone credential', async () => {
			const original = new Error('Timeout');
			const connect = jest.fn(async () => {
				throw original;
			});
			await expect(createValkeyClient(standaloneCreds, connect)).rejects.toBe(original);
			expect(connect).toHaveBeenCalledTimes(1);
		});
	});
});
