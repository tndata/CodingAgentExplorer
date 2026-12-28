using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using HookAgent;

// 1. Read all STDIN (Claude Code closes stdin after writing the hook payload)
var stdinJson = await Console.In.ReadToEndAsync();

// 2. Exit at once when the dashboard is not running. Only on Windows, which can take seconds to refuse a connection;
//    other systems refuse at once, and in WSL or a container the check could miss a dashboard on the host.
if (OperatingSystem.IsWindows() && !PortCheck.IsListening(5000)) return;

// 3. Parse to extract envelope fields; invalid JSON is treated as an empty payload
JsonNode? root = null;
try { root = JsonNode.Parse(stdinJson); } catch (JsonException) { /* invalid JSON: root stays null */ }

// 4. Collect Claude Code environment variables
var envVars = new Dictionary<string, string>();
foreach (var key in new[] { "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_REMOTE",
                             "CLAUDE_ENV_FILE", "CLAUDE_PLUGIN_ROOT",
                             "CLAUDE_EFFORT", "CLAUDE_CODE_BRIDGE_SESSION_ID" })
{
    var val = Environment.GetEnvironmentVariable(key);
    if (val is not null) envVars[key] = val;
}

// 5. Build payload matching HookEvent DTO (camelCase, matches ASP.NET Core defaults).
//    The envelope fields are read safely: a field that is missing or not a string becomes null,
//    and a payload that is not a JSON object gives an empty envelope. Nothing here may throw,
//    because a crash would make the hook fail in Claude Code.
var envelope = root as JsonObject;
var payload = new
{
    hookEventName        = ReadString(envelope, "hook_event_name") ?? "",
    sessionId            = ReadString(envelope, "session_id"),
    cwd                  = ReadString(envelope, "cwd"),
    permissionMode       = ReadString(envelope, "permission_mode"),
    transcriptPath       = ReadString(envelope, "transcript_path"),
    hookInput            = root,          // full original payload
    environmentVariables = envVars,
};

// 6. POST to CodingAgentExplorer dashboard (not the proxy port)
int exitCode = 0;
string stdout = "";
string stderr = "";
try
{
    using var http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(900) };   // for a dashboard that hangs
    var resp = await http.PostAsJsonAsync(
        "http://localhost:5000/api/hook-event", payload,
        HookJson.CamelCase);

    if (resp.IsSuccessStatusCode)
    {
        var result = await resp.Content.ReadFromJsonAsync<JsonNode>();
        exitCode = result?["exitCode"]?.GetValue<int>() ?? 0;
        stdout   = result?["stdout"]?.GetValue<string>() ?? "";
        stderr   = result?["stderr"]?.GetValue<string>() ?? "";
    }
}
catch
{
    // No reply in time, or an error: silently succeed; never block Claude Code
}

// 7. Relay stdout/stderr to Claude Code
if (!string.IsNullOrEmpty(stdout)) await Console.Out.WriteLineAsync(stdout);
if (!string.IsNullOrEmpty(stderr)) await Console.Error.WriteLineAsync(stderr);

Environment.Exit(exitCode);   // Exit code matters for blocking hooks

// Returns the field as a string, or null when it is missing or not a JSON string (never throws).
// (The indexer can throw on a payload with duplicate property names, hence the catch.)
static string? ReadString(JsonObject? obj, string name)
{
    try
    {
        return obj?[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
    }
    catch (Exception)
    {
        return null;
    }
}
