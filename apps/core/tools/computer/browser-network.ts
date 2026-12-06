/* This function runs inside the browser command's Node process. It has no access to module state. */
export async function readBrowserDocument(address: string, cookie: string) {
  const { lookup } = await import("node:dns/promises");
  const { BlockList } = await import("node:net");
  const { request } = await import("node:https");

  const excluded = new BlockList();
  for (const [address, bits] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
  ] as const) {
    excluded.addSubnet(address, bits);
  }

  const global = new BlockList();
  global.addSubnet("2000::", 3, "ipv6");
  for (const [address, bits] of [
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
  ] as const) {
    excluded.addSubnet(address, bits, "ipv6");
  }

  const url = new URL(address);
  const signal = AbortSignal.timeout(6500);
  const resolved = await lookup(url.hostname, { all: true });
  signal.throwIfAborted();

  // Some DNS64 resolvers return a translated AAAA alongside its A record.
  // Skip the duplicate and connect to the public IPv4 address directly.
  const translated = new BlockList();
  for (const { address, family } of resolved) {
    if (family === 4 && !excluded.check(address)) {
      translated.addAddress(`64:ff9b::${address}`, "ipv6");
    }
  }

  const addresses = resolved.filter(
    ({ address, family }) => family !== 6 || !translated.check(address, "ipv6"),
  );

  if (
    !addresses.length ||
    addresses.some(({ address, family }) =>
      family === 4
        ? excluded.check(address)
        : !global.check(address, "ipv6") || excluded.check(address, "ipv6"),
    )
  ) {
    throw new Error("The address does not resolve exclusively to public destinations.");
  }

  const retryable = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ETIMEDOUT",
  ]);

  const attempt = (endpoint: (typeof addresses)[number]) =>
    new Promise<{
      status: number;
      headers: { name: string; value: string }[];
      body: string;
    }>((resolve, reject) => {
      let receivedHeaders = false;

      // TLS still checks the original hostname. The connection uses the already validated IP.
      const outgoing = request(
        url,
        {
          agent: false,
          family: endpoint.family,
          lookup: (_host, _options, callback) => callback(null, endpoint.address, endpoint.family),
          headers: cookie ? { cookie } : undefined,
          signal,
        },
        async (response) => {
          receivedHeaders = true;
          try {
            const chunks: Buffer[] = [];
            let bytes = 0;
            for await (const chunk of response) {
              bytes += chunk.length;
              if (bytes > 2 * 1024 * 1024) {
                response.destroy();
                throw new Error("The browser document exceeds its size limit.");
              }

              chunks.push(chunk);
            }

            const headers: { name: string; value: string }[] = [];
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              const name = response.rawHeaders[i]!;
              if (/^(content-type|content-encoding|location|set-cookie)$/i.test(name)) {
                headers.push({ name, value: response.rawHeaders[i + 1]! });
              }
            }

            resolve({
              status: response.statusCode ?? 502,
              headers,
              body: Buffer.concat(chunks).toString("base64"),
            });
          } catch (error) {
            reject(error);
          }
        },
      );

      outgoing.once("error", (error: NodeJS.ErrnoException) => {
        reject({ error, retry: !receivedHeaders && retryable.has(error.code ?? "") });
      });

      outgoing.end();
    });

  const endpoints = [...addresses].sort((a, b) => a.family - b.family);
  for (const [index, endpoint] of endpoints.entries()) {
    signal.throwIfAborted();
    try {
      return await attempt(endpoint);
    } catch (failure) {
      const { error, retry } = failure as { error?: Error; retry?: boolean };
      if (!retry || index === endpoints.length - 1) {
        throw error ?? failure;
      }
    }
  }

  throw new Error("No public destination was available.");
}
