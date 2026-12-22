# The behaviour runs deno, git and swamp as subprocesses (see the quality-ignore comment).
ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run --allow-env --allow-sys extensions/models/
