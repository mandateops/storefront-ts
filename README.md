# Storefront

> [!WARNING]
> This repository is an example for testing money flows with MandateOps. It contains deliberately injected faults and is not intended for production use. Do not deploy it or use it to move real money.

Storefront is a TypeScript reference backend for payment intents and refunds. The source and tests cover durable webhook handling, exactly-once crediting, refund reservation, idempotency, reconciliation, and tenant isolation. External integrations are stand-ins.

## Requirements

- Bun 1.4.4 or newer.
- Docker with Compose v2 for the development and integration-test stacks.

## Quick start

```sh
bun install --frozen-lockfile
bun run typecheck
```

The development stack is defined in `deployments/compose.yaml`; it requires disposable test credentials and binds the API to `127.0.0.1:8080`.

## Tests and CI

```sh
bun run format:check
bun run lint
bun run typecheck
bun test ./tests --timeout 30000
```

The repository CI runs the Compose integration suite with `docker compose -f deployments/compose.test.yaml run --rm test`. `make check` runs the same containerized checks and removes its test volumes afterwards.

The seeded-defect tests switch on one fault at a time: duplicate credit on webhook delivery, credit before settlement, a refund without a balance check, and a fresh provider key on retry. Each test asserts the resulting money error. These are negative controls, not production-safety evidence.

### Commit hooks

Install the repository hook path once per clone:

```sh
git config core.hooksPath .githooks
```

The pre-commit hook runs `bun run format:check` and `bun run lint`.

## Limitations

- The integrations are stand-ins and the example has no production deployment or operational runbook.
- The tests use PostgreSQL and scripted provider behavior; they do not cover every database, network, or provider failure mode.
- Configuration, secrets, deployment, monitoring, and compliance controls are outside this repository.

## API

The HTTP API includes payment-intent, cancellation, refund, reconciliation, webhook, health, and history routes. Amounts are decimal strings of integer cents.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
