using System.Text.Json;

namespace HookAgent;

/// <summary>The camelCase JSON options for the dashboard call, created once.</summary>
internal static class HookJson
{
    public static readonly JsonSerializerOptions CamelCase = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
}
