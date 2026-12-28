export interface AddressLookup {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
}

/** The peer address. Behind a reverse proxy all clients share the proxy's. */
export function clientAddress(server: AddressLookup | null | undefined, request: Request): string {
  return server?.requestIP(request)?.address ?? "unknown";
}
