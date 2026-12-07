declare global {
  var crypto: {
    readonly randomUUID: () => string;
  };
}
