import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";

// RFC 6761 and RFC 2606: nobody can own a name under these, so no resolver
// should have an address for one.
const RESERVED = /(?:^|\.)(?:test|invalid|example)\.?$/i;

function notFound(hostname: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: "ENOTFOUND", errno: -3008, syscall: "getaddrinfo", hostname,
  });
}

/**
 * Give the names that fixtures use the answer that the standard promises: not
 * found. Some machines have a resolver that answers every name, often with a
 * private address, and there a made-up host looks like one on the local network.
 * All other names still go to the machine's resolver. Returns the undo.
 */
export function refuseReservedNames(): () => void {
  const lookup = dns.lookup;
  const lookupPromise = dns.promises.lookup;
  dns.lookup = Object.assign((hostname: string, ...rest: unknown[]) => {
    if (!RESERVED.test(hostname)) return (lookup as (...args: unknown[]) => void)(hostname, ...rest);
    const callback = rest.at(-1) as (error: NodeJS.ErrnoException) => void;
    process.nextTick(callback, notFound(hostname));
  }, lookup) as typeof dns.lookup;
  dns.promises.lookup = (async (hostname: string, ...rest: unknown[]) => {
    if (RESERVED.test(hostname)) throw notFound(hostname);
    return (lookupPromise as (...args: unknown[]) => unknown)(hostname, ...rest);
  }) as typeof dns.promises.lookup;
  syncBuiltinESMExports();
  return () => {
    dns.lookup = lookup;
    dns.promises.lookup = lookupPromise;
    syncBuiltinESMExports();
  };
}
