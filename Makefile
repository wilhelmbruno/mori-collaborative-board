# Mori — host-neutral development and verification commands.
#
# CI (GitHub Actions, GitLab, OpenShift Pipelines, …) should call these targets
# rather than re-implementing the steps. Commands are deliberately plain `make`
# + `sh` so any runner can execute them.
#
#   make install          # install JS deps from the lockfiles (first run)
#   make migrate          # apply database migrations (MORI_DATABASE_URL)
#   make verify           # everything a PR must pass
#   make image VERSION=…  # build the single container image
#   make publish          # tag and push the built image (IMAGE_REPO, TAGS)
#
# Requires Rust 1.100 (see rust-toolchain.toml), Node 22+ (see .nvmrc), Docker
# for `image`/`scan`/`sbom`, and `trivy`/`syft` only for those targets.

SHELL := /bin/sh

SERVER_DIR := server
CLIENT_DIR := client
MCP_DIR := mcp

VERSION ?= dev
IMAGE ?= mori:$(VERSION)
SBOM ?= mori-$(VERSION)-sbom.cdx.json
FUZZ_SECONDS ?= 10
FUZZ_TOOLCHAIN ?= nightly
FUZZ_TARGETS ?= protocol_decode json_documents invite_token
export IMAGE

.DEFAULT_GOAL := help
.PHONY: help install browsers fmt fmt-check lint typecheck build test migrate e2e verify a11y audit deny fanout-e2e fuzz-smoke image image-smoke publish sign scan sbom clean

help:
	@printf '%s\n' \
	  'make install        Install client and MCP dependencies from lockfiles' \
	  'make browsers       Install the Playwright Chromium browser' \
	  'make fmt            Format Rust code' \
	  'make fmt-check      Check Rust formatting' \
	  'make lint           Clippy (warnings as errors) + TypeScript typecheck' \
	  'make typecheck      TypeScript typecheck only' \
	  'make build          Build server, client bundle and MCP adapter' \
	  'make test           Rust unit tests + MCP tests' \
	  'make migrate        Apply database migrations (MORI_DATABASE_URL)' \
	  'make e2e            Build, then run every end-to-end suite' \
	  'make a11y           Accessibility checks (axe + keyboard/contrast; builds first)' \
	  'make verify         fmt-check + lint + test + e2e (the PR gate)' \
	  'make fanout-e2e     Multi-replica Redis/Valkey e2e (needs MORI_TEST_* URLs)' \
	  'make fuzz-smoke     Short cargo-fuzz runs for protocol/JSON/token parsers (needs cargo-fuzz + nightly)' \
	  'make deny           Rust dependency policy (advisories/bans/licenses/sources)' \
	  'make audit          Dependency advisories, cargo-deny, and license checks (needs cargo-audit, cargo-deny)' \
	  'make image          Build the image (VERSION=dev by default)' \
	  'make image-smoke    Smoke-test the built image (needs Docker; IMAGE=…)' \
	  'make publish        Tag and push IMAGE to IMAGE_REPO for each tag in TAGS' \
	  'make sign           Sign and attest the published image (needs cosign; IMAGE_REPO, SBOM)' \
	  'make scan           Trivy scan the image (requires trivy)' \
	  'make sbom           Write a CycloneDX SBOM (requires syft)' \
	  'make clean          Remove build artifacts' \
	  '' \
	  'Environment: VERSION=<tag> controls image tags; IMAGE=<repo:tag> overrides.'

install:
	cd $(CLIENT_DIR) && npm ci
	cd $(MCP_DIR) && npm ci

browsers:
	cd $(CLIENT_DIR) && npx playwright install chromium

fmt:
	cd $(SERVER_DIR) && cargo fmt

fmt-check:
	cd $(SERVER_DIR) && cargo fmt --check

lint:
	cd $(SERVER_DIR) && cargo clippy --all-targets -- -D warnings
	cd $(CLIENT_DIR) && npm run typecheck

typecheck:
	cd $(CLIENT_DIR) && npm run typecheck

build:
	cd $(SERVER_DIR) && cargo build
	cd $(CLIENT_DIR) && npm run build
	cd $(MCP_DIR) && npm run build

test:
	cd $(SERVER_DIR) && cargo test
	cd $(MCP_DIR) && npm test
	node --test scripts/check-licenses.test.mjs scripts/lib/frames.test.mjs scripts/publish-tags.test.mjs scripts/publish.test.mjs scripts/sign-image.test.mjs

migrate:
	cd $(SERVER_DIR) && cargo run -- migrate

e2e: build
	node scripts/e2e.mjs
	node scripts/oidc-e2e.mjs
	node scripts/mcp-e2e.mjs
	cd $(CLIENT_DIR) && npx playwright test

a11y: build
	cd $(CLIENT_DIR) && npx playwright test e2e/a11y.spec.ts

fanout-e2e: build
	@test -n "$$MORI_TEST_POSTGRES_URL" || { echo 'MORI_TEST_POSTGRES_URL is required' >&2; exit 1; }
	@test -n "$$MORI_TEST_REDIS_URL" || { echo 'MORI_TEST_REDIS_URL is required' >&2; exit 1; }
	node scripts/fanout-e2e.mjs

fuzz-smoke:
	@command -v cargo-fuzz >/dev/null 2>&1 || { echo 'cargo-fuzz is not installed; install with: cargo install cargo-fuzz --locked' >&2; exit 1; }
	@set -eu; cd $(SERVER_DIR); \
	for target in $(FUZZ_TARGETS); do \
		echo "Fuzzing $$target for $(FUZZ_SECONDS)s"; \
		cargo +$(FUZZ_TOOLCHAIN) fuzz run $$target -- -max_total_time=$(FUZZ_SECONDS); \
	done

verify: fmt-check lint test e2e

deny:
	@command -v cargo-deny >/dev/null 2>&1 || { echo 'cargo-deny is not installed; install with: cargo install cargo-deny --locked' >&2; exit 1; }
	cargo deny --manifest-path $(SERVER_DIR)/Cargo.toml --config deny.toml check

audit: deny
	sh scripts/audit.sh

image:
	docker build -t $(IMAGE) .

image-smoke:
	@command -v docker >/dev/null 2>&1 || { echo 'Docker is not installed' >&2; exit 1; }
	IMAGE=$(IMAGE) node scripts/image-smoke.mjs

publish:
	@test -n "$$IMAGE_REPO" || { echo 'IMAGE_REPO is required (e.g. ghcr.io/owner/repo)' >&2; exit 1; }
	@test -n "$$TAGS" || { echo 'TAGS is required (space-separated tags)' >&2; exit 1; }
	@set -eu; set -f; set -- $$TAGS; \
	for tag in "$$@"; do \
		case "$$tag" in \
			''|.*|-*|*[!A-Za-z0-9._-]*) echo "invalid image tag: $$tag" >&2; exit 1 ;; \
		esac; \
		if [ "$${#tag}" -gt 128 ]; then echo "invalid image tag (too long): $$tag" >&2; exit 1; fi; \
		docker tag "$$IMAGE" "$$IMAGE_REPO:$$tag"; \
		docker push "$$IMAGE_REPO:$$tag"; \
	done

sign:
	@test -n "$$IMAGE_REPO" || { echo 'IMAGE_REPO is required (e.g. ghcr.io/owner/repo)' >&2; exit 1; }
	@test -f "$(SBOM)" || { echo "SBOM not found: $(SBOM) (run make sbom)" >&2; exit 1; }
	@command -v cosign >/dev/null 2>&1 || { echo 'cosign is not installed' >&2; exit 1; }
	IMAGE="$(IMAGE)" IMAGE_REPO="$$IMAGE_REPO" SBOM="$(SBOM)" node scripts/sign-image.mjs

scan:
	@command -v trivy >/dev/null 2>&1 || { echo 'trivy is not installed' >&2; exit 1; }
	trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed $(IMAGE)

sbom:
	@command -v syft >/dev/null 2>&1 || { echo 'syft is not installed' >&2; exit 1; }
	syft $(IMAGE) -o cyclonedx-json > mori-$(VERSION)-sbom.cdx.json
	@echo "Wrote mori-$(VERSION)-sbom.cdx.json"

clean:
	cd $(SERVER_DIR) && cargo clean
	rm -rf $(CLIENT_DIR)/dist $(MCP_DIR)/dist
