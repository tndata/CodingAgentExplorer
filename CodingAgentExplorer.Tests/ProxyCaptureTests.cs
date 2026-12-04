using System.Diagnostics;
using System.Net.Http.Headers;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Proxy;
using CodingAgentExplorer.Services;
using Microsoft.AspNetCore.Http;

namespace CodingAgentExplorer.Tests;

public class SseLineTests
{
    // Feeds raw SSE lines through the same line parser the proxy uses.
    private static ProxiedRequest Lines(bool isMcp, params string[] lines)
    {
        var request = new ProxiedRequest();
        var stopwatch = Stopwatch.StartNew();
        string? eventType = null;
        var firstTokenSeen = false;
        foreach (var line in lines)
            CaptureTransformProvider.ProcessSseLine(line, request, stopwatch, isMcp, ref eventType, ref firstTokenSeen);
        return request;
    }

    [Theory]
    [InlineData("data: {\"a\":1}", "{\"a\":1}")]
    [InlineData("data:{\"a\":1}", "{\"a\":1}")]   // no space after the colon is valid SSE
    [InlineData("data:  x", " x")]                  // only one space is removed
    [InlineData("data:", "")]
    public void Data_field_is_read_with_or_without_a_space(string line, string expected)
    {
        Assert.True(CaptureTransformProvider.TryReadSseField(line, "data", out var value));
        Assert.Equal(expected, value);
    }

    [Theory]
    [InlineData("datax: y")]
    [InlineData(": a comment")]
    [InlineData("data")]
    [InlineData("")]
    [InlineData("event: data")]
    public void Other_lines_are_not_data(string line)
        => Assert.False(CaptureTransformProvider.TryReadSseField(line, "data", out _));

    [Fact]
    public void Events_without_a_space_are_captured_and_parsed()
    {
        var r = Lines(false,
            "event:message_start",
            """data:{"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":12}}}""",
            "",
            "event:message_delta",
            """data:{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}""",
            "");

        Assert.Equal(2, r.SseEvents.Count);
        Assert.Equal("message_start", r.SseEvents[0].EventType);
        Assert.Equal(12, r.InputTokens);
        Assert.Equal(3, r.OutputTokens);
    }

    [Fact]
    public void Mcp_message_without_a_space_is_captured()
    {
        var r = Lines(true, "event:message", """data:{"jsonrpc":"2.0","id":1,"result":{}}""", "");

        Assert.Single(r.SseEvents);
        Assert.Equal("message", r.SseEvents[0].EventType);
        Assert.StartsWith("{\"jsonrpc\"", r.SseEvents[0].Data);
    }

    [Fact]
    public void Blank_line_ends_the_event_type()
    {
        var r = Lines(true, "event: first", "data: 1", "", "data: 2");

        Assert.Equal("first", r.SseEvents[0].EventType);
        Assert.Null(r.SseEvents[1].EventType);
    }
}

public class HopByHopTests
{
    [Theory]
    [InlineData("Connection")]
    [InlineData("proxy-connection")]
    [InlineData("Keep-Alive")]
    [InlineData("Transfer-Encoding")]
    [InlineData("Upgrade")]
    [InlineData("TE")]
    [InlineData("Trailer")]
    [InlineData("Proxy-Authenticate")]
    [InlineData("Proxy-Authorization")]
    [InlineData("Content-Length")]
    public void Hop_by_hop_headers_are_not_copied_to_the_SSE_response(string name)
        => Assert.True(CaptureTransformProvider.IsHopByHopHeader(name));

    [Theory]
    [InlineData("Content-Type")]
    [InlineData("request-id")]
    [InlineData("anthropic-ratelimit-tokens-remaining")]
    public void End_to_end_headers_are_copied(string name)
        => Assert.False(CaptureTransformProvider.IsHopByHopHeader(name));
}

public class RedactionTests
{
    [Fact]
    public void Cookies_and_proxy_credentials_are_redacted_in_request_headers()
    {
        var source = new HeaderDictionary
        {
            ["Cookie"] = "session=test-secret-cookie",
            ["Proxy-Authorization"] = "Basic test-secret-proxy",
            ["Accept"] = "application/json",
        };
        var target = new Dictionary<string, string>();

        CaptureTransformProvider.CopyHeadersWithRedaction(source, target);

        Assert.Equal(CaptureTransformProvider.Redacted, target["Cookie"]);
        Assert.Equal(CaptureTransformProvider.Redacted, target["Proxy-Authorization"]);
        Assert.Equal("application/json", target["Accept"]);
        Assert.DoesNotContain("test-secret", string.Concat(target.Values));
    }

    [Fact]
    public void Set_Cookie_is_redacted_in_response_headers()
    {
        using var response = new HttpResponseMessage();
        response.Headers.Add("Set-Cookie", "session=test-secret-cookie; HttpOnly");
        response.Headers.Add("request-id", "req_1");
        response.Content = new StringContent("{}");
        response.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        var target = new Dictionary<string, string>();

        CaptureTransformProvider.CopyHeadersWithRedaction(response.Headers, target);
        CaptureTransformProvider.CopyHeadersWithRedaction(response.Content.Headers, target);

        Assert.Equal(CaptureTransformProvider.Redacted, target["Set-Cookie"]);
        Assert.Equal("req_1", target["request-id"]);
        Assert.StartsWith("application/json", target["Content-Type"]);
        Assert.DoesNotContain("test-secret", string.Concat(target.Values));
    }
}

public class McpDestinationTests
{
    [Fact]
    public void Valid_destination_is_normalised_and_split()
    {
        var config = new McpProxyConfig();
        var token = config.GetChangeToken();

        Assert.True(config.TrySetDestination("  https://gitmcp.io/tndata/CloudDebugger/  ", out var error));
        Assert.Null(error);
        Assert.Equal("https://gitmcp.io/tndata/CloudDebugger", config.DestinationUrl);
        Assert.Equal(("https://gitmcp.io", "/tndata/CloudDebugger"), config.ParseDestination());
        Assert.True(token.HasChanged);
    }

    [Theory]
    [InlineData("gitmcp.io/tndata/CloudDebugger")]
    [InlineData("ftp://example.com")]
    [InlineData("https://user:secret@example.com/mcp")]
    [InlineData("https://example.com/mcp?token=x")]
    public void Invalid_destination_is_rejected_and_changes_nothing(string url)
    {
        var config = new McpProxyConfig();
        Assert.True(config.TrySetDestination("https://example.com/mcp", out _));
        var token = config.GetChangeToken();

        Assert.False(config.TrySetDestination(url, out var error));
        Assert.False(string.IsNullOrEmpty(error));
        Assert.Equal("https://example.com/mcp", config.DestinationUrl);
        Assert.False(token.HasChanged);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void Empty_destination_clears_it(string? url)
    {
        var config = new McpProxyConfig();
        Assert.True(config.TrySetDestination("https://example.com/mcp", out _));

        Assert.True(config.TrySetDestination(url, out _));
        Assert.Null(config.DestinationUrl);
        Assert.Null(config.ParseDestination());
    }
}
