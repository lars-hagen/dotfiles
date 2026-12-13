## Claude

Shared systems need care: infrastructure, shared config, CI, and anything that deploys or that others depend on.

- On shared systems, investigate freely, then state the plan before the first mutating step and wait for my go-ahead unless my request already names that change.
- Before any mutating command, confirm the target (account, kube context, workspace, profile) from the active config.
- Prefer reversible steps: plan, diff or dry run before apply; know the rollback.
- Stay in scope. Report adjacent problems; fix them only when they block the task.
- Reviews: run the reviewer on `claude-opus-5-5`, effort medium.
- `Edit` makes one replacement per call. Batch independent `Edit` calls in one message, use `replace_all` for repeated text, and use `Write` for a file that mostly changes.
