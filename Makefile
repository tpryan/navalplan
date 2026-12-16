# Makefile
ifneq (,$(wildcard ./.env))
    include .env
    export
endif

PROJECT_ID?=navallog
REGION=us-central1
REPO_NAME=navalplan

# Database Local Config
DB_CONTAINER_NAME=navalplan-db
DB_NAME=${NAVALPLAN_DB_NAME}
DB_USER=${NAVALPLAN_DB_USER}
DB_PASS=${NAVALPLAN_DB_PASS}
DB_PORT=${NAVALPLAN_DB_PORT}

# Migrations
MIGRATE_IMAGE=migrate/migrate
MIGRATE_PATH=code/app/db/migrations
DB_URL=postgres://$(DB_USER):$(DB_PASS)@localhost:$(DB_PORT)/$(DB_NAME)?sslmode=disable

# Production DB Config
PROD_INSTANCE=wakelogdb
PROD_CONN_NAME=$(shell gcloud config get-value project 2>/dev/null):$(REGION):$(PROD_INSTANCE)
PROD_DB_NAME=navalplan
PROD_DB_USER=navalplan_user
STORAGE_BUCKET=navallog-system
EVAL_DEST_BUCKET?=gs://$(STORAGE_BUCKET)/eval_results
# PROD_DB_USER and PROD_DB_PASS must be set in your environment for migrate-prod targets.

# Cloud SQL Auth Proxy binary (downloaded on demand to .bin/)
CLOUD_SQL_PROXY_VERSION=v2.14.1
CLOUD_SQL_PROXY=.bin/cloud-sql-proxy

# golang-migrate binary for prod targets — avoids Podman VM networking issues
MIGRATE_BIN_VERSION=v4.18.1
MIGRATE_BIN=.bin/migrate

# Go
# GO_FILES is unused and was causing blowups on export due to finding everything in vendor/

# ADK CLI — prefer venv if present
ADK?=$(shell [ -f ./venv/bin/adk ] && echo ./venv/bin/adk || echo adk)

.PHONY: run db-start db-stop db-reset test test-unit test-all vet vet-backend vet-researcher eval eval-all eval-agent eval-compare eval-harbourmaster eval-pilot eval-commodore eval-specialist eval-lookout eval-submit eval-submit-all eval-submit-harbourmaster eval-submit-pilot eval-submit-commodore eval-submit-specialist eval-submit-lookout eval-results eval-list eval-runs build-js clean-static run-frontend run-agent dev migrate-up migrate-down migrate-create migrate-prod migrate-version migrate-force migrate-prod-version migrate-prod-force tidy setup-adk install-cloud-sql-proxy install-migrate

# --- Development ---

# 1. RUN: Builds the frontend first, then runs Go serving that static folder
run: build-js
	@echo "Starting NavalPlan backend (Production Mode)..."
	# Variables are automatically loaded from .env
	cd code/app/backend && NAVALPLAN_CONTENT_DIR=./static.min go run -mod=vendor .
# 2. BUILD: The master build command
build: build-js

# 2. RUN-BACKEND: Runs the Go backend without rebuilding JS (for dev)
run-backend:
	@echo "Starting NavalPlan backend (API Only)..."
	@pids=$$(lsof -ti :8080 2>/dev/null); [ -n "$$pids" ] && echo "$$pids" | xargs kill -9 2>/dev/null || true
	@rm -f code/app/backend/navalplan-backend code/app/backend/app
	mkdir -p code/app/backend/static.min
	cd code/app/backend && NAVALPLAN_CONTENT_DIR=./static.min go run -mod=vendor . < /dev/null

# 3. CLEAN: Removes the old static files from the backend
clean-static:
	rm -rf code/app/backend/static.min

# 4. BUILD-JS: Installs deps and runs Vite Build
build-js: clean-static
	@echo "Building Frontend..."
	@if [ -z "$$NAVALPLAN_FRONTEND_MAPS_API_KEY" ]; then \
		echo "Error: NAVALPLAN_FRONTEND_MAPS_API_KEY is not set. Please set it in your environment or .env file."; \
		exit 1; \
	fi
	cd code/app/frontend && npm install
	cd code/app/frontend && npm run build

# --- Frontend ---

run-frontend:
	@echo "Starting NavalPlan frontend..."
	cd code/app/frontend && npm run dev

# --- Agent ---

run-agent:
	@echo "Starting NavalPlan Researcher Agent..."
	@pids=$$(lsof -ti :8081 2>/dev/null); [ -n "$$pids" ] && echo "$$pids" | xargs kill -9 2>/dev/null || true
	# Requires GEMINI_API_KEY to be set
	cd code/services/researcher && go run -mod=vendor . < /dev/null

setup-adk:
	@echo "Setting up ADK..."
	@if [ -d venv ]; then \
		./venv/bin/pip install "google-adk[a2a,eval]"; \
	else \
		pip install "google-adk[a2a,eval]" || echo "Warning: Could not install google-adk[a2a,eval] globally. Please ensure it is installed."; \
	fi

# --- Combined Dev ---

setup:
	@echo "Setting up NavalPlan..."
	@if [ ! -f .env ]; then \
		echo "Creating .env from .env.example..."; \
		cp .env.example .env; \
		echo "WARNING: You must edit .env with your API keys (Google, Google Maps) before running!"; \
	else \
		echo ".env already exists. Skipping copy."; \
	fi
	@echo "Installing Go dependencies..."
	@make deps
	@echo "Installing Frontend dependencies..."
	@cd code/app/frontend && npm install
	@echo "Setup complete."
	@echo "1. Edit .env"
	@echo "2. Run 'make db-start' to start the database."
	@echo "3. Run 'make dev' to start the application."

setup-secrets:
	@chmod +x scripts/setup_secrets.sh
	@./scripts/setup_secrets.sh

setup-infra:
	@chmod +x scripts/setup_infra.sh
	@./scripts/setup_infra.sh

dev: db-start build-js
	@echo "Cleaning up any existing processes and stale binaries on ports 8080 and 8081..."
	@pids=$$(lsof -ti :8080 :8081 2>/dev/null); [ -n "$$pids" ] && echo "$$pids" | xargs kill -9 2>/dev/null || true
	@rm -f code/app/backend/navalplan-backend code/app/backend/app code/services/researcher/researcher code/services/researcher/researcher-service code/services/researcher/navalplan-agent
	@echo "Starting Backend, Frontend, and Agent..."
	@echo "Press Ctrl+C to stop all."
	@(trap 'kill 0' SIGINT; make run-backend & make run-agent & (sleep 3 && make run-frontend) & wait)

dev-mine: 
	curl -X POST "http://localhost:8080/api/v1/discovery/mine?month=all" \
		-H "Authorization: Bearer ${NAVALPLAN_SYSTEM_KEY}" \
		-H "X-Requested-With: XMLHttpRequest"

dev-prune:
	curl -X POST "http://localhost:8080/api/v1/discovery/prune?month=all" \
		-H "Authorization: Bearer ${NAVALPLAN_SYSTEM_KEY}" \
		-H "X-Requested-With: XMLHttpRequest"


# --- Database (Podman/Docker) ---

db-start:
	@echo "Starting Database container ($(DB_CONTAINER_NAME))..."
	@if ! podman info >/dev/null 2>&1; then \
		echo "Podman is not running. Attempting to start Podman machine..."; \
		podman machine start || (echo "Error: Failed to start Podman machine. Please start it manually." && exit 1); \
	fi
	@if podman inspect $(DB_CONTAINER_NAME) >/dev/null 2>&1; then \
		echo "Container $(DB_CONTAINER_NAME) exists. Starting..."; \
		podman start $(DB_CONTAINER_NAME); \
	else \
		echo "Creating and starting container $(DB_CONTAINER_NAME)..."; \
		podman run -d \
			--name $(DB_CONTAINER_NAME) \
			-p $(DB_PORT):5432 \
			-e POSTGRES_USER=$(DB_USER) \
			-e POSTGRES_PASSWORD=$(DB_PASS) \
			-e POSTGRES_DB=$(DB_NAME) \
			postgres:15-alpine; \
	fi
	@echo "Waiting for DB to accept connections..."
	@timeout=30; \
	until podman exec $(DB_CONTAINER_NAME) pg_isready -U $(DB_USER) >/dev/null 2>&1 || [ $$timeout -le 0 ]; do \
		echo "Waiting for DB... ($$timeout)"; \
		sleep 1; \
		timeout=$$((timeout-1)); \
	done; \
	if [ $$timeout -le 0 ]; then echo "Timed out waiting for DB"; exit 1; fi
	@make migrate-up
	@make db-seed || echo "Seeding skipped (likely already seeded)"

db-stop:
	@echo "Stopping Database..."
	@podman stop $(DB_CONTAINER_NAME) || true
	@podman rm $(DB_CONTAINER_NAME) || true

db-reset: db-stop db-start
	@echo "Database has been reset and migrations applied."

db-schema:
	@echo "Applying schema (DEPRECATED: use migrate-up)..."
	@podman exec -i $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME) < code/app/db/schema.sql

db-seed:
	@echo "Seeding database..."
	@podman exec -i $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME) < code/app/db/seed.sql

db-console:
	@podman exec -it $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME)

add-admin:
	@if [ -z "$(EMAIL)" ]; then echo "Usage: make add-admin EMAIL=user@example.com"; exit 1; fi
	@echo "Ensuring admin status for $(EMAIL)..."
	@EXISTING_ID=$$(podman exec -i $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME) -t -c "SELECT id FROM person WHERE email = '$(EMAIL)';" | xargs); \
	if [ -n "$$EXISTING_ID" ]; then \
		echo "User exists (ID: $$EXISTING_ID). Promoting to admin..."; \
		podman exec -i $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME) -c "UPDATE person SET is_admin = TRUE WHERE id = $$EXISTING_ID;"; \
	else \
		echo "User does not exist. Creating admin invitation..."; \
		podman exec -i $(DB_CONTAINER_NAME) psql -U $(DB_USER) -d $(DB_NAME) -c "INSERT INTO invitation (email, is_admin) VALUES ('$(EMAIL)', TRUE) ON CONFLICT (email) DO UPDATE SET is_admin = TRUE;"; \
	fi
	@echo "Done."
	
add-admin-prod: .bin/cloud-sql-proxy
	@if [ -z "$(EMAIL)" ]; then echo "Usage: make add-admin-prod EMAIL=user@example.com"; exit 1; fi
	@set -a; [ -f .env ] && . ./.env; set +a; \
	if [ -z "$$PROD_DB_USER" ] || [ -z "$$PROD_DB_PASS" ]; then \
		echo "Error: PROD_DB_USER and PROD_DB_PASS must be set in .env or environment."; \
		exit 1; \
	fi; \
	echo "Ensuring admin status for $(EMAIL) in PRODUCTION..."; \
	PROXY_LOG=$$(mktemp); \
	$(CLOUD_SQL_PROXY) --port 5434 $(PROD_CONN_NAME) > $$PROXY_LOG 2>&1 & PID=$$!; \
	echo "Waiting for Cloud SQL Auth Proxy (PID: $$PID)..."; \
	for i in $$(seq 1 15); do \
		kill -0 $$PID 2>/dev/null || { echo "Proxy crashed. Output:"; cat $$PROXY_LOG; rm -f $$PROXY_LOG; exit 1; }; \
		bash -c "echo > /dev/tcp/127.0.0.1/5434" 2>/dev/null && { echo "Proxy ready."; break; }; \
		[ $$i -eq 15 ] && { echo "Proxy not ready after 15s. Output:"; cat $$PROXY_LOG; kill $$PID; rm -f $$PROXY_LOG; exit 1; }; \
		sleep 1; \
	done; \
	rm -f $$PROXY_LOG; \
	PGPASSWORD=$$PROD_DB_PASS psql -h 127.0.0.1 -p 5434 -U $$PROD_DB_USER -d $(PROD_DB_NAME) -c "UPDATE person SET is_admin = TRUE WHERE email = '$(EMAIL)';" | grep "UPDATE 1" || \
	PGPASSWORD=$$PROD_DB_PASS psql -h 127.0.0.1 -p 5434 -U $$PROD_DB_USER -d $(PROD_DB_NAME) -c "INSERT INTO invitation (email, is_admin) VALUES ('$(EMAIL)', TRUE) ON CONFLICT (email) DO UPDATE SET is_admin = TRUE;"; \
	kill $$PID; \
	echo "Done."

# --- Migrations ---

migrate-create:
	@echo "Creating a new migration..."
	@read -p "Migration name: " name; \
	podman run --rm -v $(PWD)/$(MIGRATE_PATH):/migrations:Z $(MIGRATE_IMAGE) create -ext sql -dir /migrations -seq $$name

migrate-up:
	@echo "Applying migrations..."
	@podman run --rm -v $(PWD)/$(MIGRATE_PATH):/migrations:Z --network host $(MIGRATE_IMAGE) -path=/migrations/ -database "$(DB_URL)" up

migrate-down:
	@echo "Rolling back migrations..."
	@podman run --rm -v $(PWD)/$(MIGRATE_PATH):/migrations:Z --network host $(MIGRATE_IMAGE) -path=/migrations/ -database "$(DB_URL)" down 1

migrate-version:
	@podman run --rm -v $(PWD)/$(MIGRATE_PATH):/migrations:Z --network host $(MIGRATE_IMAGE) -path=/migrations/ -database "$(DB_URL)" version

migrate-force:
	@read -p "Force version: " version; \
	podman run --rm -v $(PWD)/$(MIGRATE_PATH):/migrations:Z --network host $(MIGRATE_IMAGE) -path=/migrations/ -database "$(DB_URL)" force $$version

migrate-prod-force: .bin/cloud-sql-proxy .bin/migrate
	@echo "Force-setting PRODUCTION schema version (use this to mark existing schema as migrated)..."
	@set -a; [ -f .env ] && . ./.env; set +a; \
	if [ -z "$$PROD_DB_USER" ] || [ -z "$$PROD_DB_PASS" ]; then \
		echo "Error: PROD_DB_USER and PROD_DB_PASS must be set in .env or environment."; \
		exit 1; \
	fi; \
	read -p "Force version: " version; \
	PROXY_LOG=$$(mktemp); \
	$(CLOUD_SQL_PROXY) --port 5434 $(PROD_CONN_NAME) > $$PROXY_LOG 2>&1 & PID=$$!; \
	echo "Waiting for Cloud SQL Auth Proxy (PID: $$PID)..."; \
	for i in $$(seq 1 15); do \
		kill -0 $$PID 2>/dev/null || { echo "Proxy crashed. Output:"; cat $$PROXY_LOG; rm -f $$PROXY_LOG; exit 1; }; \
		bash -c "echo > /dev/tcp/127.0.0.1/5434" 2>/dev/null && { echo "Proxy ready."; break; }; \
		[ $$i -eq 15 ] && { echo "Proxy not ready after 15s. Output:"; cat $$PROXY_LOG; kill $$PID; rm -f $$PROXY_LOG; exit 1; }; \
		sleep 1; \
	done; \
	rm -f $$PROXY_LOG; \
	$(MIGRATE_BIN) -path=$(MIGRATE_PATH) \
		-database "postgres://$$PROD_DB_USER:$$PROD_DB_PASS@127.0.0.1:5434/$(PROD_DB_NAME)?sslmode=disable" force $$version; \
	kill $$PID

# Downloads the Cloud SQL Auth Proxy binary for the current OS/arch if not already present.
# Override with: CLOUD_SQL_PROXY=/usr/local/bin/cloud-sql-proxy make migrate-prod
.bin/cloud-sql-proxy:
	@mkdir -p .bin
	@echo "Downloading Cloud SQL Auth Proxy $(CLOUD_SQL_PROXY_VERSION)..."
	@OS=$$(uname -s | tr '[:upper:]' '[:lower:]'); \
	ARCH=$$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/'); \
	curl -fsSL -o .bin/cloud-sql-proxy \
		"https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/$(CLOUD_SQL_PROXY_VERSION)/cloud-sql-proxy.$${OS}.$${ARCH}"
	@chmod +x .bin/cloud-sql-proxy

install-cloud-sql-proxy: .bin/cloud-sql-proxy

.bin/migrate:
	@mkdir -p .bin
	@echo "Downloading golang-migrate $(MIGRATE_BIN_VERSION)..."
	@OS=$$(uname -s | tr '[:upper:]' '[:lower:]'); \
	ARCH=$$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/'); \
	curl -fsSL -o /tmp/migrate.tar.gz \
		"https://github.com/golang-migrate/migrate/releases/download/$(MIGRATE_BIN_VERSION)/migrate.$${OS}-$${ARCH}.tar.gz"; \
	tar -xzf /tmp/migrate.tar.gz -C .bin migrate; \
	rm /tmp/migrate.tar.gz
	@chmod +x .bin/migrate

install-migrate: .bin/migrate

migrate-prod: .bin/cloud-sql-proxy .bin/migrate
	@echo "Applying migrations to PRODUCTION ($(PROD_INSTANCE)) via Cloud SQL Auth Proxy..."
	@set -a; [ -f .env ] && . ./.env; set +a; \
	if [ -z "$$PROD_DB_USER" ] || [ -z "$$PROD_DB_PASS" ]; then \
		echo "Error: PROD_DB_USER and PROD_DB_PASS must be set in .env or environment."; \
		exit 1; \
	fi; \
	echo -n "Are you sure you want to migrate PRODUCTION? [y/N] "; \
	read ans; \
	if [ "$$ans" != "y" ]; then \
		echo "Aborting."; \
		exit 1; \
	fi; \
	PROXY_LOG=$$(mktemp); \
	$(CLOUD_SQL_PROXY) --port 5434 $(PROD_CONN_NAME) > $$PROXY_LOG 2>&1 & PID=$$!; \
	echo "Waiting for Cloud SQL Auth Proxy (PID: $$PID)..."; \
	for i in $$(seq 1 15); do \
		kill -0 $$PID 2>/dev/null || { echo "Proxy crashed. Output:"; cat $$PROXY_LOG; rm -f $$PROXY_LOG; exit 1; }; \
		bash -c "echo > /dev/tcp/127.0.0.1/5434" 2>/dev/null && { echo "Proxy ready."; break; }; \
		[ $$i -eq 15 ] && { echo "Proxy not ready after 15s. Output:"; cat $$PROXY_LOG; kill $$PID; rm -f $$PROXY_LOG; exit 1; }; \
		sleep 1; \
	done; \
	rm -f $$PROXY_LOG; \
	$(MIGRATE_BIN) -path=$(MIGRATE_PATH) \
		-database "postgres://$$PROD_DB_USER:$$PROD_DB_PASS@127.0.0.1:5434/$(PROD_DB_NAME)?sslmode=disable" up; \
	status=$$?; \
	kill $$PID; \
	exit $$status

migrate-prod-version: .bin/cloud-sql-proxy .bin/migrate
	@echo "Checking PRODUCTION schema version..."
	@set -a; [ -f .env ] && . ./.env; set +a; \
	if [ -z "$$PROD_DB_USER" ] || [ -z "$$PROD_DB_PASS" ]; then \
		echo "Error: PROD_DB_USER and PROD_DB_PASS must be set in .env or environment."; \
		exit 1; \
	fi; \
	PROXY_LOG=$$(mktemp); \
	$(CLOUD_SQL_PROXY) --port 5434 $(PROD_CONN_NAME) > $$PROXY_LOG 2>&1 & PID=$$!; \
	echo "Waiting for Cloud SQL Auth Proxy (PID: $$PID)..."; \
	for i in $$(seq 1 15); do \
		kill -0 $$PID 2>/dev/null || { echo "Proxy crashed. Output:"; cat $$PROXY_LOG; rm -f $$PROXY_LOG; exit 1; }; \
		bash -c "echo > /dev/tcp/127.0.0.1/5434" 2>/dev/null && { echo "Proxy ready."; break; }; \
		[ $$i -eq 15 ] && { echo "Proxy not ready after 15s. Output:"; cat $$PROXY_LOG; kill $$PID; rm -f $$PROXY_LOG; exit 1; }; \
		sleep 1; \
	done; \
	rm -f $$PROXY_LOG; \
	$(MIGRATE_BIN) -path=$(MIGRATE_PATH) \
		-database "postgres://$$PROD_DB_USER:$$PROD_DB_PASS@127.0.0.1:5434/$(PROD_DB_NAME)?sslmode=disable" version; \
	kill $$PID

# --- Testing ---

test: test-backend test-frontend
test-unit: test
test-all: test eval-all

test-backend:
	@echo "Running Backend Tests..."
	cd code/app/backend && go test ./... -cover
	cd code/services/researcher && go test ./... -cover

test-frontend:
	@echo "Running Frontend Tests..."
	cd code/app/frontend && npm test

vet: vet-backend vet-researcher

vet-backend:
	@echo "Vetting Backend..."
	cd code/app/backend && go vet ./...

vet-researcher:
	@echo "Vetting Researcher Agent..."
	cd code/services/researcher && go vet ./...

# --- Evaluation ---

MODELS ?= gemini-3.5-flash-lite,gemini-4-argon,claude-haiku-4-5@20251001,claude-sonnet-4-5@20250929

# Per-case attempt deadline (any Go duration, e.g. 8m). Slow reasoning models on
# deep tool chains need more than the 4m default. GO_TEST_TIMEOUT is the outer
# `go test` budget and must stay comfortably above the per-case value.
EVAL_CASE_TIMEOUT ?= 4m
GO_TEST_TIMEOUT ?= 90m

eval:
	@echo "Running Go-native researcher agent evaluations..."
	@cd code/services/researcher && RUN_EVAL=1 AGENTS="$(AGENTS)" CASES="$(CASES)" EVAL_CASE_TIMEOUT="$(EVAL_CASE_TIMEOUT)" go test -mod=vendor -v -timeout 45m -run '^TestEval$$' .

eval-all: eval

eval-compare:
	@echo "Running Go-native multi-model evaluation comparison..."
	@cd code/services/researcher && RUN_EVAL=1 MODELS="$(MODELS)" AGENTS="$(AGENTS)" CASES="$(CASES)" EVAL_CASE_TIMEOUT="$(EVAL_CASE_TIMEOUT)" go test -mod=vendor -v -timeout $(GO_TEST_TIMEOUT) -run '^TestEval_ModelComparison$$' .

eval-harbourmaster:
	@$(MAKE) eval AGENTS=harbourmaster

eval-pilot:
	@$(MAKE) eval AGENTS=pilot

eval-commodore:
	@$(MAKE) eval AGENTS=commodore

eval-specialist:
	@$(MAKE) eval AGENTS=specialist

eval-lookout:
	@$(MAKE) eval AGENTS=lookout

eval-debrief:
	@$(MAKE) eval AGENTS=debrief

eval-facility-discovery:
	@$(MAKE) eval AGENTS=facility_discovery

eval-hydrographic-pilot:
	@$(MAKE) eval AGENTS=hydrographic_pilot

# Legacy Python ADK evaluation targets
eval-adk-compare:
	@bash code/services/researcher/eval/compare_models.sh $(MODELS)

eval-adk-agent:
	@if [ "$(VERBOSE)" != "1" ]; then \
		echo "Evaluating NavalPlan Agent ($$AGENT)... (Set VERBOSE=1 for full output)"; \
	else \
		echo "Starting NavalPlan Agent ($$AGENT) for evaluation..."; \
	fi
	@mkdir -p .adk
	@ln -sf $$(pwd)/.env code/services/researcher/.env
	@echo "from . import agent" > code/services/researcher/__init__.py
	@if [ "$(VERBOSE)" != "1" ]; then \
		(cd code/services/researcher && go run -mod=vendor .) > /dev/null 2>&1 & echo $$! > agent.pid; \
	else \
		(cd code/services/researcher && go run -mod=vendor .) & echo $$! > agent.pid; \
	fi
	@sleep 15
	@if ! lsof -i :8081 > /dev/null; then \
		echo "Error: Agents failed to start on port 8081"; \
		kill $$(cat agent.pid) 2>/dev/null || true; \
		rm agent.pid; \
		exit 1; \
	fi; \
	if [ "$$AGENT" = "harbourmaster" ]; then CARD="http://localhost:8081/invoke/agent-card.json"; else CARD="http://localhost:8081/invoke/$$AGENT/agent-card.json"; fi; \
	echo "import os, sys" > code/services/researcher/agent.py; \
	echo "_d = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, _d); sys.path.insert(0, os.path.join(_d, os.pardir))" >> code/services/researcher/agent.py; \
	echo "from eval_a2a_shim import make_root_agent" >> code/services/researcher/agent.py; \
	echo "root_agent = make_root_agent(name='$${AGENT}_agent', agent_card='$$CARD')" >> code/services/researcher/agent.py; \
	echo "agent = root_agent" >> code/services/researcher/agent.py; \
	CONFIG_FLAG=""; \
	if [ -f "code/services/researcher/eval/$$AGENT/test_config.json" ]; then \
		CONFIG_FLAG="--config_file_path=code/services/researcher/eval/$$AGENT/test_config.json"; \
	fi; \
	if [ "$(VERBOSE)" != "1" ]; then \
		PYTHONWARNINGS=ignore $(ADK) eval code/services/researcher code/services/researcher/eval/$$AGENT/$$AGENT.test.json $$CONFIG_FLAG 2>/dev/null | tee code/services/researcher/eval.out | grep -A 10 "Eval Run Summary"; \
	else \
		$(ADK) eval code/services/researcher code/services/researcher/eval/$$AGENT/$$AGENT.test.json $$CONFIG_FLAG --print_detailed_results | tee code/services/researcher/eval.out; \
	fi; \
	EXIT_CODE=$$?; \
	if grep -qE "Tests failed: [1-9]|Overall Eval Status: FAILED" code/services/researcher/eval.out || ! grep -q "Tests passed:" code/services/researcher/eval.out; then \
		EXIT_CODE=1; \
	fi; \
	lsof -ti :8081 | xargs kill -9 2>/dev/null || true; \
	rm -f agent.pid; \
	rm -f code/services/researcher/.env code/services/researcher/eval.out; \
	rm -f code/services/researcher/__init__.py code/services/researcher/agent.py; \
	exit $$EXIT_CODE

eval-adk:
	@echo "Compiling Go researcher service..."
	@(cd code/services/researcher && go build -mod=vendor -o researcher-service .)
	@echo "Starting Go agent service once for parallel evaluation..."
	@mkdir -p .adk
	@ln -sf $$(pwd)/.env code/services/researcher/.env
	@echo "from . import agent" > code/services/researcher/__init__.py
	@(cd code/services/researcher && ./researcher-service) > agent.log 2>&1 & echo $$! > agent.pid
	@echo "Waiting for Go agent service to start on port 8081..."
	@for i in $$(seq 1 15); do \
		if lsof -i :8081 > /dev/null; then \
			break; \
		fi; \
		sleep 1; \
	done
	@if ! lsof -i :8081 > /dev/null; then \
		echo "Error: Agents failed to start on port 8081"; \
		echo "=== AGENT SERVICE LOGS (agent.log) ==="; \
		cat agent.log; \
		echo "====================================="; \
		kill $$(cat agent.pid) 2>/dev/null || true; \
		rm -f agent.pid agent.log code/services/researcher/researcher-service code/services/researcher/.env code/services/researcher/__init__.py; \
		exit 1; \
	fi
	@echo "Starting evaluations in parallel..."
	@EXIT_CODE=0; \
	pids=""; \
	for agent in harbourmaster pilot commodore specialist lookout; do \
		( \
			TEMP_DIR="code/services/researcher/eval_temp_$$agent"; \
			rm -rf $$TEMP_DIR; \
			mkdir -p $$TEMP_DIR; \
			echo "from . import agent" > $$TEMP_DIR/__init__.py; \
			ln -sf $$(pwd)/.env $$TEMP_DIR/.env; \
			if [ "$$agent" = "harbourmaster" ]; then CARD="http://localhost:8081/invoke/agent-card.json"; else CARD="http://localhost:8081/invoke/$$agent/agent-card.json"; fi; \
			echo "import os, sys" > $$TEMP_DIR/agent.py; \
			echo "_d = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, _d); sys.path.insert(0, os.path.join(_d, os.pardir))" >> $$TEMP_DIR/agent.py; \
			echo "from eval_a2a_shim import make_root_agent" >> $$TEMP_DIR/agent.py; \
			echo "root_agent = make_root_agent(name='$${agent}_agent', agent_card='$$CARD')" >> $$TEMP_DIR/agent.py; \
			echo "agent = root_agent" >> $$TEMP_DIR/agent.py; \
			CONFIG_FLAG=""; \
			if [ -f "code/services/researcher/eval/$$agent/test_config.json" ]; then \
				CONFIG_FLAG="--config_file_path=code/services/researcher/eval/$$agent/test_config.json"; \
			fi; \
			if [ "$(VERBOSE)" != "1" ]; then \
				PYTHONWARNINGS=ignore $(ADK) eval $$TEMP_DIR code/services/researcher/eval/$$agent/$$agent.test.json $$CONFIG_FLAG 2>/dev/null | tee $$TEMP_DIR/eval.out | grep -A 10 "Eval Run Summary"; \
			else \
				$(ADK) eval $$TEMP_DIR code/services/researcher/eval/$$agent/$$agent.test.json $$CONFIG_FLAG --print_detailed_results | tee $$TEMP_DIR/eval.out; \
			fi; \
			RC=$$?; \
			if grep -qE "Tests failed: [1-9]|Overall Eval Status: FAILED" $$TEMP_DIR/eval.out || ! grep -q "Tests passed:" $$TEMP_DIR/eval.out; then \
				RC=1; \
			fi; \
			exit $$RC; \
		) & \
		pids="$$pids $$!"; \
	done; \
	for pid in $$pids; do \
		wait $$pid || EXIT_CODE=1; \
	done; \
	lsof -ti :8081 | xargs kill -9 2>/dev/null || true; \
	rm -f agent.pid agent.log code/services/researcher/researcher-service; \
	rm -f code/services/researcher/.env code/services/researcher/__init__.py; \
	rm -rf code/services/researcher/eval_temp_*; \
	exit $$EXIT_CODE

eval-submit-harbourmaster:
	@$(MAKE) eval-submit AGENT=harbourmaster

eval-submit-pilot:
	@$(MAKE) eval-submit AGENT=pilot

eval-submit-commodore:
	@$(MAKE) eval-submit AGENT=commodore

eval-submit-specialist:
	@$(MAKE) eval-submit AGENT=specialist

eval-submit-lookout:
	@$(MAKE) eval-submit AGENT=lookout

eval-submit-all:
	@$(MAKE) eval-submit AGENT=all

eval-submit:
	@if [ -z "$$AGENT" ] || [ "$$AGENT" = "all" ]; then \
		echo "Submitting evaluations for all researcher agents..."; \
		for a in harbourmaster pilot commodore specialist lookout; do \
			echo "\n=== Submitting $$a evaluation ==="; \
			$(MAKE) eval-submit AGENT=$$a DEST="$(DEST)" RESOURCE_NAME="$(RESOURCE_NAME)" || true; \
		done; \
	else \
		DEST_FLAG=""; \
		if [ -n "$$DEST" ]; then \
			DEST_FLAG="--dest $$DEST"; \
		elif [ -n "$(EVAL_DEST_BUCKET)" ]; then \
			DEST_FLAG="--dest $(EVAL_DEST_BUCKET)"; \
		fi; \
		RES_ID=""; \
		if [ -n "$$RESOURCE_NAME" ]; then \
			RES_ID="$$RESOURCE_NAME"; \
		elif [ -f "code/services/researcher/deployment_metadata.json" ]; then \
			RES_ID=$$(grep -o '"remote_agent_runtime_id": "[^"]*"' code/services/researcher/deployment_metadata.json | cut -d'"' -f4); \
		fi; \
		RESOURCE_FLAG=""; \
		if [ -n "$$RES_ID" ]; then RESOURCE_FLAG="--resource-name $$RES_ID"; fi; \
		PROJECT_FLAG=""; \
		if [ -n "$$PROJECT" ]; then \
			PROJECT_FLAG="--project $$PROJECT"; \
		elif [ -n "$$RES_ID" ]; then \
			PROJ_VAL=$$(echo "$$RES_ID" | cut -d'/' -f2); \
			if [ -n "$$PROJ_VAL" ]; then PROJECT_FLAG="--project $$PROJ_VAL"; fi; \
		fi; \
		REGION_FLAG=""; \
		if [ -n "$$REGION" ]; then \
			REGION_FLAG="--region $$REGION"; \
		elif [ -n "$$RES_ID" ]; then \
			REG_VAL=$$(echo "$$RES_ID" | cut -d'/' -f4); \
			if [ -n "$$REG_VAL" ]; then REGION_FLAG="--region $$REG_VAL"; fi; \
		fi; \
		CONFIG_FLAG=""; \
		if [ -f "code/services/researcher/eval/$$AGENT/eval_config.yaml" ]; then \
			CONFIG_FLAG="--config code/services/researcher/eval/$$AGENT/eval_config.yaml"; \
		fi; \
		DATASET_PATH="code/services/researcher/eval/$$AGENT/$$AGENT.dataset.json"; \
		if [ ! -f "$$DATASET_PATH" ]; then \
			DATASET_PATH="code/services/researcher/eval/$$AGENT/$$AGENT.test.json"; \
		fi; \
		echo "Submitting $$AGENT evaluation dataset to Agent Platform Eval Service..."; \
		agents-cli eval submit --dataset $$DATASET_PATH $$CONFIG_FLAG $$DEST_FLAG $$RESOURCE_FLAG $$PROJECT_FLAG $$REGION_FLAG; \
	fi

eval-results:
	@if [ -z "$(RUN_ID)" ]; then \
		echo "Usage: make eval-results RUN_ID=<projects/.../locations/.../evaluationRuns/...> [OUTPUT=dir]"; \
		exit 1; \
	fi
	@PROJ_VAL=$$(echo "$(RUN_ID)" | cut -d'/' -f2); \
	REG_VAL=$$(echo "$(RUN_ID)" | cut -d'/' -f4); \
	OUT_FLAG="--output ./artifacts/grade_results"; \
	if [ -n "$(OUTPUT)" ]; then OUT_FLAG="--output $(OUTPUT)"; fi; \
	mkdir -p ./artifacts/grade_results; \
	echo "Retrieving evaluation results for $(RUN_ID)..."; \
	agents-cli eval results --run-id "$(RUN_ID)" --project "$$PROJ_VAL" --region "$$REG_VAL" $$OUT_FLAG

eval-list:
	@PYTHON_BIN=""; \
	if [ -f "/Users/tpryan/.local/share/uv/tools/google-agents-cli/bin/python" ]; then \
		PYTHON_BIN="/Users/tpryan/.local/share/uv/tools/google-agents-cli/bin/python"; \
	elif command -v uv >/dev/null 2>&1; then \
		PYTHON_BIN="uv run python3"; \
	elif [ -f "venv/bin/python" ]; then \
		PYTHON_BIN="venv/bin/python"; \
	else \
		PYTHON_BIN="python3"; \
	fi; \
	PROJ_FLAG=""; \
	if [ -n "$(PROJECT)" ]; then PROJ_FLAG="--project $(PROJECT)"; fi; \
	REG_FLAG=""; \
	if [ -n "$(REGION)" ]; then REG_FLAG="--region $(REGION)"; fi; \
	LIMIT_FLAG=""; \
	if [ -n "$(LIMIT)" ]; then LIMIT_FLAG="--limit $(LIMIT)"; fi; \
	$$PYTHON_BIN code/services/researcher/eval/list_runs.py $$PROJ_FLAG $$REG_FLAG $$LIMIT_FLAG

eval-runs: eval-list

deps: deps-backend deps-researcher

deps-backend:
	cd code/app/backend && go mod tidy && go mod vendor

deps-researcher:
	cd code/services/researcher && go mod tidy && go mod vendor

tidy: tidy-backend tidy-researcher

tidy-backend:
	cd code/app/backend && go mod tidy && go mod vendor

tidy-researcher:
	cd code/services/researcher && go mod tidy && go mod vendor

# --- Deployment ---

build-agent-ci:
	@echo "Building and pushing Agent CI builder image..."
	gcloud builds submit --project $(PROJECT_ID) --config .cloudbuild/cloudbuild-agent-ci.yaml .

deploy-agent:
	@echo "Deploying Agent..."
	gcloud builds submit --project $(PROJECT_ID) --config .cloudbuild/cloudbuild-agent.yaml --substitutions=_SHORT_SHA=$(shell git rev-parse --short HEAD 2>/dev/null || echo latest) .

deploy-agent-runtime:
	@echo "Deploying Researcher Agent to Vertex AI Agent Runtime..."
	cd code/services/researcher && agents-cli deploy \
		--project $(PROJECT_ID) \
		--region $(REGION) \
		--deployment-target agent_runtime \
		--service-name navalplan-researcher \
		--secrets="NAVALPLAN_BACKEND_MAPS_API_KEY=NAVALPLAN_BACKEND_MAPS_API_KEY,GEMINI_API_KEY=NAVALPLAN_GEMINI_KEY,NAVALPLAN_TIDAL_UKTIDAL_API_KEY=NAVALPLAN_TIDAL_UKTIDAL_API_KEY,NAVALPLAN_TIDAL_NIWA_API_KEY=NAVALPLAN_TIDAL_NIWA_API_KEY" \
		--update-env-vars="NAVALPLAN_AGENT_MODEL=gemini-3.5-flash-lite,NAVALPLAN_COMMODORE_MODEL=gemini-4-argon,ENV=production,GOOGLE_CLOUD_PROJECT=$(PROJECT_ID),GCP_PROJECT=$(PROJECT_ID),NAVALPLAN_DISABLE_TRACING=false,OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_and_event,NAVALPLAN_RESOURCE_ID=projects/$(PROJECT_ID)/locations/$(REGION)/reasoningEngines/1643463669536784384,OTEL_RESOURCE_ATTRIBUTES=cloud.resource_id=projects/$(PROJECT_ID)/locations/$(REGION)/reasoningEngines/1643463669536784384,OTEL_TRACES_EXPORTER=google_cloud_trace,COAST_PILOT_CORPUS_ID=coast-pilot-corpus,NGA_CORPUS_ID=nga-sailing-directions-corpus,LNM_CORPUS_ID=uscg-lnm-corpus,VERTEX_LOCATION=us-central1" \
		--no-confirm-project

deploy-backend:
	@echo "Deploying Backend..."
	gcloud builds submit --project $(PROJECT_ID) --config .cloudbuild/cloudbuild.yaml --substitutions=_SHORT_SHA=$(shell git rev-parse --short HEAD 2>/dev/null || echo latest) .

deploy-scheduler:
	@echo "Deploying Cloud Scheduler Jobs..."
	@if [ -z "$(APP_URL)" ] || [ -z "$(SYSTEM_KEY)" ]; then \
		echo "Error: APP_URL and SYSTEM_KEY must be set."; \
		echo "Usage: make deploy-scheduler APP_URL=https://... SYSTEM_KEY=..."; \
		exit 1; \
	fi
	gcloud scheduler jobs create http mine-monthly-content \
		--schedule="0 0 1 * *" \
		--uri="$(APP_URL)/api/v1/discovery/mine?month=all" \
		--http-method=POST \
		--headers="Authorization=Bearer $(SYSTEM_KEY),X-Requested-With=CloudScheduler" \
		--location=$(REGION) \
		--description="Triggers discovery mining for all months" \
		--quiet || \
	gcloud scheduler jobs update http mine-monthly-content \
		--schedule="0 0 1 * *" \
		--uri="$(APP_URL)/api/v1/discovery/mine?month=all" \
		--http-method=POST \
		--headers="Authorization=Bearer $(SYSTEM_KEY),X-Requested-With=CloudScheduler" \
		--location=$(REGION) \
		--quiet
	gcloud scheduler jobs create http navalplan-update-safety-alert-hourly \
		--schedule="0 * * * *" \
		--uri="$(APP_URL)/api/admin/maintenance" \
		--http-method=POST \
		--headers="Authorization=Bearer $(SYSTEM_KEY),X-Requested-With=CloudScheduler,Content-Type=application/json" \
		--location=$(REGION) \
		--description="Hourly maintenance job for weather and lookout safety audits" \
		--quiet || \
	gcloud scheduler jobs update http navalplan-update-safety-alert-hourly \
		--schedule="0 * * * *" \
		--uri="$(APP_URL)/api/admin/maintenance" \
		--http-method=POST \
		--headers="Authorization=Bearer $(SYSTEM_KEY),X-Requested-With=CloudScheduler,Content-Type=application/json" \
		--location=$(REGION) \
		--quiet


# --- Agent Registry ---

NAVALPLAN_RESEARCHER_URL?=$(shell gcloud run services describe navalplan-researcher --region $(REGION) --format='value(status.url)' 2>/dev/null)

register-registry: register-researcher register-mcp register-agents-all

register-researcher:
	@echo "Registering Base Researcher Service in Agent Registry..."
	@if [ -z "$(NAVALPLAN_RESEARCHER_URL)" ]; then \
		echo "Error: Could not determine researcher service URL. Is it deployed?"; \
		exit 1; \
	fi
	gcloud alpha agent-registry services create navalplan-researcher \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Researcher Service" \
		--description "The base service for all NavalPlan agents." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL),protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-researcher \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Researcher Service" \
		--description "The base service for all NavalPlan agents." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL),protocolBinding=http-json"

register-mcp:
	@echo "Registering MCP Service in Agent Registry..."
	@if [ -z "$(NAVALPLAN_RESEARCHER_URL)" ]; then \
		echo "Error: Could not determine researcher service URL. Is it deployed?"; \
		exit 1; \
	fi
	gcloud alpha agent-registry services create navalplan-mcp \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan MCP Tools" \
		--description "Provides nautical tools for tides, weather, and safety alerts." \
		--mcp-server-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/mcp/tools,protocolBinding=jsonrpc" || \
	gcloud alpha agent-registry services update navalplan-mcp \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan MCP Tools" \
		--description "Provides nautical tools for tides, weather, and safety alerts." \
		--mcp-server-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/mcp/tools,protocolBinding=jsonrpc"

register-agents-all: register-harbourmaster register-pilot register-commodore register-specialist register-lookout

register-harbourmaster:
	@echo "Registering Harbourmaster Agent..."
	gcloud alpha agent-registry services create navalplan-harbourmaster \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Harbourmaster" \
		--description "Main coordinator for nautical operations." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/harbourmaster,protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-harbourmaster \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Harbourmaster" \
		--description "Main coordinator for nautical operations." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/harbourmaster,protocolBinding=http-json"

register-pilot:
	@echo "Registering Pilot Agent..."
	gcloud alpha agent-registry services create navalplan-pilot \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Pilot" \
		--description "Expert in local navigation and nautical rules." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/pilot,protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-pilot \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Pilot" \
		--description "Expert in local navigation and nautical rules." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/pilot,protocolBinding=http-json"

register-commodore:
	@echo "Registering Commodore Agent..."
	gcloud alpha agent-registry services create navalplan-commodore \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Commodore" \
		--description "High-level strategic planning and fleet management." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/commodore,protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-commodore \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Commodore" \
		--description "High-level strategic planning and fleet management." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/commodore,protocolBinding=http-json"

register-specialist:
	@echo "Registering Specialist Agent..."
	gcloud alpha agent-registry services create navalplan-specialist \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Specialist" \
		--description "Technical specialist for specific maritime tasks." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/specialist,protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-specialist \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Specialist" \
		--description "Technical specialist for specific maritime tasks." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/specialist,protocolBinding=http-json"

register-lookout:
	@echo "Registering Lookout Agent..."
	gcloud alpha agent-registry services create navalplan-lookout \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Lookout" \
		--description "Monitoring and alerting for maritime safety." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/lookout,protocolBinding=http-json" || \
	gcloud alpha agent-registry services update navalplan-lookout \
		--project $(shell gcloud config get-value project) \
		--location global \
		--display-name "NavalPlan Lookout" \
		--description "Monitoring and alerting for maritime safety." \
		--agent-spec-type=no-spec \
		--interfaces "url=$(NAVALPLAN_RESEARCHER_URL)/invoke/lookout,protocolBinding=http-json"

register-agents:
	@echo "Registering Agents in Gemini Enterprise..."
	@if [ -z "$(GEMINI_ENTERPRISE_APP_ID)" ]; then \
		echo "Error: GEMINI_ENTERPRISE_APP_ID is not set."; \
		exit 1; \
	fi
	# Use agents-cli publish for agent registration if available
	@if [ -f "./venv/bin/agents-cli" ]; then \
		./venv/bin/agents-cli publish gemini-enterprise \
			--gemini-enterprise-app-id $(GEMINI_ENTERPRISE_APP_ID) \
			--interactive; \
	else \
		echo "Warning: agents-cli not found. Skipping Gemini Enterprise publishing."; \
	fi

setup-infra-rag:
	@echo "Setting up RAG Infrastructure via Cloud Build..."
	gcloud builds submit --config .cloudbuild/cloudbuild-infra-rag.yaml .

deploy-nautical-sync-job:
	@echo "Building and deploying nautical-sync Cloud Run Job via Cloud Build..."
	gcloud builds submit --config .cloudbuild/cloudbuild-nautical-sync.yaml .

sync-lnm-weekly:
	@echo "Staging latest USCG Weekly LNM PDFs to GCS and triggering uscg-lnm-corpus RAG import..."
	@YEAR=$$(date -u +%G); \
	WEEK=$$(date -u +%V); \
	PREV_WEEK=$$(printf "%02d" $$((10#$$WEEK - 1))); \
	PREV2_WEEK=$$(printf "%02d" $$((10#$$WEEK - 2))); \
	for d in 01:d1 05:d5 07:d7 08g:d8g 08r:d8r 09:d9 11:d11 13:d13 14:d14 17:d17; do \
		pfx="$${d%%:*}"; dist="$${d##*:}"; \
		for w in $$WEEK $$PREV_WEEK $$PREV2_WEEK; do \
			f="lnm$${pfx}$${w}$${YEAR}.pdf"; \
			if curl --cacert /etc/ssl/cert.pem -sfL -A "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" \
				"https://navcen.uscg.gov/sites/default/files/pdf/lnms/$${f}" -o "/tmp/$${f}"; then \
				echo "Uploaded $${f} -> gs://$(PROJECT_ID)-nautical-publications/uscg-lnm/latest/$${dist}/$${f}"; \
				gcloud storage cp "/tmp/$${f}" "gs://$(PROJECT_ID)-nautical-publications/uscg-lnm/latest/$${dist}/$${f}"; \
				rm -f "/tmp/$${f}"; \
				break; \
			fi; \
		done; \
	done
	gcloud run jobs execute nautical-sync --region=$(REGION) --project=$(PROJECT_ID) --update-env-vars=SYNC_TARGET=lnm --wait
