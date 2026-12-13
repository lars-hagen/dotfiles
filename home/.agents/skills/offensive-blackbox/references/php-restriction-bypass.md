# PHP execution and restriction bypass

Load this reference after evidence identifies PHP and an execution-adjacent primitive. PHP version, SAPI, operating system, process manager, extensions, framework, and hosting model determine the viable chain. A generic `disable_functions` payload list is noisy and often wrong.

## Build the execution model

Collect:

```text
PHP and framework version
operating system and architecture
SAPI and process manager
web server and reverse proxy
document root and current working directory
loaded extensions
disabled functions
open_basedir
upload and temporary directories
session handler and save path
include path and autoload behavior
writable, readable, includable, and executable paths
available binaries and delegate processes
environment variables and service credentials
```

Use direct output, errors, headers, framework artifacts, package manifests, and behavior to corroborate the model.

## Rank exploit families from evidence

### Direct evaluation and command sinks

Trace user input into dynamic includes, template engines, expression evaluators, shell wrappers, process APIs, database features, job arguments, and framework debug functions. Confirm execution with a unique output or durable side effect, then identify process identity and environment.

### Upload, include, and configuration composition

Test whether uploaded or written content can be interpreted through:

- Direct web reachability.
- Local or remote include paths.
- Template and autoload resolution.
- `.user.ini`, web-server configuration, or per-directory handler changes.
- Log, cache, session, temporary, generated, or compiled files.
- Alternate extensions, handler mappings, path-info behavior, and content-type confusion.

`disable_functions` is a system-level directive in normal modern configurations; `ini_set()` does not clear it at runtime. `auto_prepend_file` is useful when writable per-directory configuration can cause an attacker-controlled file to load, but it does not itself erase disabled functions.

### PHP-CGI and process-manager paths

Fingerprint CGI versus FastCGI/FPM and correlate the exact version, platform, locale, proxy behavior, and exposed interface with current advisories. PHP-CGI argument-injection families are highly deployment-specific. FastCGI/FPM exposure can turn a network or server-side request primitive into execution when request parameters, script filename, and filesystem placement align.

### Local file inclusion composition

Combine file inclusion with controllable session data, upload progress, logs, temporary files, environment sources, generated files, package tooling, or stream wrappers. Record which parser consumes the file and whether attacker-controlled bytes survive normalization before execution.

### Stream filters and native-library chains

Inventory available stream wrappers, filters, encodings, and native library versions. Correlate exact glibc, iconv, image, archive, XML, and document-processing behavior with current exploit intelligence. File-read-to-execution chains require precise heap, filter, parser, and version conditions; use an observed oracle for each stage rather than assuming the published chain transfers intact.

### Delegate and helper processes

PHP applications commonly invoke mailers, image and document converters, archive tools, media processors, package managers, database clients, and framework workers. Map controllable arguments, environment, configuration, filenames, search paths, and callback destinations. A helper process may provide execution even when PHP process functions are unavailable.

### FFI, extensions, and native interfaces

When FFI or a vulnerable native extension is available, map callable libraries, extension configuration, exposed functions, memory interactions, and version-specific advisories. Treat the extension as a separate attack surface with its own execution identity and sandboxing.

### Framework secrets and object construction

Use exposed application keys, serialization formats, signed cookies, cache objects, queue payloads, session stores, and framework-specific gadget surfaces to seek identity forgery or server-side object construction. Match framework, dependency versions, key material, serializer, and reachable consuming operation.

### Schedulers and durable execution

Inspect cron entries, queue workers, deployment hooks, writable startup files, framework schedulers, cache warmers, log processors, and generated configuration. Determine which identity consumes each writable artifact and when.

## Convert execution into mission authority

After establishing execution:

1. Record identity, groups, operating system, architecture, runtime, container indicators, and process tree.
2. Inventory environment secrets, configuration, source, mounted credentials, service-account material, databases, queues, object stores, and control-plane clients.
3. Map local and internal network reach from the execution context.
4. Follow service identities into higher-authority interfaces.
5. Establish the durable access required by the mission and verify its retrieval path from clean state.
6. Feed every new host, service, identity, credential, and artifact into the authority graph.
7. Preserve the exact execution call, output, artifacts, and resulting state.

An unavailable function disproves one exact path. It says nothing about includes, parsers, helpers, FPM, native extensions, framework gadgets, schedulers, or newly exposed identities.
