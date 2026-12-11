# Local services

Run the Node processes on the host and keep the Qwen inference server in WSL. The optional Compose stack supplies PostgreSQL for room history and the outbox, and a Temporal development server for workflows. Both have named volumes. If you already run either service, start only the other with `docker compose up -d --wait postgres` or `docker compose up -d --wait temporal`. [PostgreSQL image](https://hub.docker.com/_/postgres) · [Temporal development server](https://docs.temporal.io/cli/command-reference/server)

## Start local state services

From the repository root in PowerShell, with Docker Compose v2 running Linux containers:

```powershell
docker compose up -d --wait
docker compose ps
$env:DATABASE_URL = 'postgresql://clungus:clungus@127.0.0.1:5432/clungus'
$env:TEMPORAL_ADDRESS = '127.0.0.1:7233'
$env:TEMPORAL_NAMESPACE = 'default'
```

Open [Temporal UI](http://127.0.0.1:8233) to inspect conversation and job workflows. To stop the services and keep their state, run `docker compose down`. Use the same repository and Compose project when starting them again. The Compose credentials and Temporal development mode are for loopback development. For a long-lived deployment, point the workers at your managed PostgreSQL and Temporal services. [Temporal hosting guide](https://docs.temporal.io/self-hosted-guide)

## Connect to Qwen in WSL

Windows can reach a server listening in WSL through localhost forwarding. The existing llama.cpp server on this machine advertises `qwen3.8-27b`. To inspect the model IDs from the same host as the worker, run the following in PowerShell. Set the URL and model ID to match your server if they differ. [WSL networking](https://learn.microsoft.com/windows/wsl/networking)

```powershell
$env:CLUNGUS_MODEL_BASE_URL = 'http://127.0.0.1:9931/v1'
(Invoke-RestMethod "$env:CLUNGUS_MODEL_BASE_URL/models").data | Select-Object id
$env:CLUNGUS_MODEL = 'qwen3.8-27b'
```

The local router reads `/etc/trashcan-ai/models.ini`. The Qwen section overrides the shared defaults with `parallel = 2`, `ctx-size = 65536`, and `cont-batching = true`. On this llama.cpp build that provides 32,768 tokens per slot. The router can keep one model loaded and serve both requests from that model. Check the effective slot sizes after changing the preset:

```powershell
Invoke-RestMethod 'http://127.0.0.1:9931/slots?model=qwen3.8-27b' | ForEach-Object { $_ | Select-Object id, n_ctx, is_processing }
```

Set `CLUNGUS_INFERENCE_SLOTS` on the worker to match. It defaults to two. [llama.cpp server options](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

This request checks whether the server returns a structured tool call that Clungus can execute. The probe supplies a read-only example function and inspects the response locally.

```powershell
$probe = @{
    model = $env:CLUNGUS_MODEL
    messages = @(@{role = 'user'; content = 'Call read_clock once to get the time in UTC.'})
    tools = @(@{
        type = 'function'
        function = @{
            name = 'read_clock'
            description = 'Read the clock for a time zone'
            parameters = @{
                type = 'object'
                properties = @{zone = @{type = 'string'; enum = @('UTC')}}
                required = @('zone')
            }
        }
    })
    tool_choice = 'auto'
} | ConvertTo-Json -Depth 12

$response = Invoke-RestMethod -Method Post -Uri "$env:CLUNGUS_MODEL_BASE_URL/chat/completions" -ContentType 'application/json' -Body $probe
$response.choices[0].message.tool_calls | ConvertTo-Json -Depth 5
```

Look for a call ID, the function name `read_clock`, and arguments containing `UTC`. A function name printed only as chat text indicates that tool calls still need configuring in the server. After checking the endpoint, start the processes from the [repository README](../README.md). Environment variables set with `$env:` apply to that PowerShell session and processes launched from it.
