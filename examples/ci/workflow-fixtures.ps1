$ErrorActionPreference = 'Stop'

try {
    if ($args.Count -gt 1 -or ($args.Count -eq 1 -and $args[0] -cnotin @('--preflight-only', '--check-runner-error'))) {
        throw 'Invalid arguments'
    }

    # Refuse pre-Node inputs by presence, not by whether they look harmless.
    $inherited = [Environment]::GetEnvironmentVariables('Process')
    foreach ($key in $inherited.Keys) {
        if ($key -ieq 'NODE_TEST_CONTEXT' -and $inherited[$key] -ceq 'child-v8') {
            continue
        }
        if ($key -imatch '^NODE_' -or $key -iin @(
            'OPENSSL_CONF', 'OPENSSL_CONF_INCLUDE', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
            'UV_THREADPOOL_SIZE', 'PLAYWRIGHT_HOST_PLATFORM_OVERRIDE'
        )) {
            throw 'Unsupported inherited setting'
        }
    }

    $root = Join-Path $PSScriptRoot '../..'
    Set-Location -LiteralPath $root
    $node = Get-Command node.exe -CommandType Application | Select-Object -First 1
    $entry = Join-Path $PSScriptRoot 'workflow-fixtures.ts'
    & $node.Source $entry @args
    exit $LASTEXITCODE
} catch {
    [Console]::Error.Write("AppReady fixture proof failed.`n")
    exit 1
}
