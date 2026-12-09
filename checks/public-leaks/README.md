# Public leak check

Call this action from a public repository workflow with `contents: read`. Pin
the action to a full Ostrom commit SHA. First check out the consumer repository
at the workspace root. On pull requests, scan the default merge checkout with
depth 2 so the scanner can also inspect lines added since the base commit.

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  with:
    persist-credentials: false
    fetch-depth: 2
- uses: onsager-ai/ostrom/checks/public-leaks@<full-commit-sha>
  with:
    mode: report-only
    pr-merge-checkout: 'true'
```

With `pr-merge-checkout` enabled, the action checks that the checkout matches
`GITHUB_SHA`, both merge parents are present, and the second parent matches
the PR head. It compares the merge
checkout to its first parent, which can be newer than the event base. Workflows
with a different checkout can omit this input to use the event base.

Both modes report the file, line and rule without printing matched values.
`report-only` is the action default and exits 0 after a completed scan, even
with findings. Switch to `enforce` to exit 1 on findings. Both modes exit 2
when the scanner cannot complete its work, for example when the pull request
base is missing from the checkout.
