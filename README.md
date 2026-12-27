# Anemone V2

Independent market deployments · v2.0.0-alpha.1

Each deployment seals one immutable set of terms and its own reward pool. Native SUI staking is implemented. The lending adapter is a test fixture only. No public deployment or independent audit is claimed.

## Local checks

Use Node 22.13 or later and Sui CLI 1.78.1.

```sh
npm ci
npm run build
npm test
npm run v2:build
npm run v2:test
npm run v2:plan
npm run v2:localnet
```

See the [market guide](v2/README.md), [Move core](v2/sources/market.move) and [SDK](sdk/v2.ts).

## License

[MIT License](LICENSE) · Copyright (c) 2026 NemoProtocolLabs
