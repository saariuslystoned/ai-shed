# Contributing

Follow [local setup and verification](README.md#verify). Keep changes focused, explain the user-visible behavior, and include an offline regression test. Test both valid input and denial when changing authentication, configuration, or job admission.

Use synthetic owners, `.invalid` domains, and temporary directories. Do not include personal configuration, captures, tokens, or provider responses. New test files import `acp-runtime/test/isolated-tmpdir.mjs` first using a relative path.

Stage new paths so the feature map and export checks can see them. Run `./bin/verify-ai-shed quick` and include its result in your pull request. Live calls and deployments are not required. Contributions are under the [MIT license](LICENSE).
