# The commands below run the example with Docker Compose.
COMPOSE_DEV  := docker compose -f deployments/compose.yaml -p storefront
COMPOSE_TEST := docker compose -f deployments/compose.test.yaml -p storefront-test

.PHONY: up down check

## Runs Storefront (PostgreSQL, migrations, API and worker) against Stitch Express test mode.
up:
	$(COMPOSE_DEV) up --build

down:
	$(COMPOSE_DEV) down -v

## Formatting, lint, type checks, unit and integration tests in containers.
check:
	$(COMPOSE_TEST) run --rm --build test; status=$$?; $(COMPOSE_TEST) down -v; exit $$status
