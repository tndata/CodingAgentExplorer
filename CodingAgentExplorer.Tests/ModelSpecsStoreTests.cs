using System.Text.Json;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Services;

namespace CodingAgentExplorer.Tests;

public class ModelSpecsStoreTests
{
    // The hub's camelCase JSON options, created once and reused.
    private static readonly JsonSerializerOptions CamelCase = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    // Shaped like the first page of GET /v1/models?limit=1000 (two models, trimmed).
    private const string ModelList = """
        {"data":[
          {"type":"model","id":"claude-opus-5-5","display_name":"Claude Opus 5.5","max_input_tokens":1000000,"max_tokens":128000},
          {"type":"model","id":"claude-haiku-4-5","display_name":"Claude Haiku 4.5","max_input_tokens":200000,"max_tokens":64000}
        ],"has_more":false,"first_id":"claude-opus-5-5","last_id":"claude-haiku-4-5"}
        """;

    private static ProxiedRequest ModelsResponse(string path = "/v1/models?limit=1000",
        int status = 200, string? body = ModelList, string method = "GET") => new()
    {
        Method = method,
        Path = path,
        StatusCode = status,
        ResponseBody = body,
    };

    [Fact]
    public void Starts_empty()
    {
        Assert.Null(new ModelSpecsStore().Current);
    }

    [Fact]
    public void Stores_a_successful_model_list()
    {
        var store = new ModelSpecsStore();

        Assert.True(store.TryUpdate(ModelsResponse()));

        var data = store.Current!.Value.GetProperty("data");
        Assert.Equal(2, data.GetArrayLength());
        Assert.Equal(1000000, data[0].GetProperty("max_input_tokens").GetInt32());
    }

    [Theory]
    [InlineData("/v1/models")]
    [InlineData("/v1/models/")]
    [InlineData("/v1/models?limit=1000")]
    [InlineData("/v1/models?beta=true&limit=1000")]
    [InlineData("/prefix/v1/models?limit=20")]
    public void Accepts_first_page_paths(string path)
    {
        Assert.True(new ModelSpecsStore().TryUpdate(ModelsResponse(path)));
    }

    [Theory]
    [InlineData("/v1/models?limit=1000&after_id=claude-haiku-4-5")]
    [InlineData("/v1/models?before_id=claude-opus-5-5")]
    [InlineData("/v1/models/claude-opus-5-5")]
    [InlineData("/v1/messages")]
    [InlineData("/v1/messages/count_tokens")]
    public void Ignores_other_paths_and_later_pages(string path)
    {
        var store = new ModelSpecsStore();
        Assert.False(store.TryUpdate(ModelsResponse(path)));
        Assert.Null(store.Current);
    }

    [Theory]
    [InlineData(401)]
    [InlineData(429)]
    [InlineData(500)]
    public void Ignores_failed_responses(int status)
    {
        var store = new ModelSpecsStore();
        Assert.False(store.TryUpdate(ModelsResponse(status: status, body: """{"type":"error","error":{"type":"x"}}""")));
        Assert.Null(store.Current);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("""{"data":{}}""")]
    [InlineData("""{"has_more":false}""")]
    public void Ignores_bodies_that_are_not_a_model_list(string? body)
    {
        var store = new ModelSpecsStore();
        Assert.False(store.TryUpdate(ModelsResponse(body: body)));
        Assert.Null(store.Current);
    }

    [Fact]
    public void Ignores_a_post()
    {
        Assert.False(new ModelSpecsStore().TryUpdate(ModelsResponse(method: "POST")));
    }

    [Fact]
    public void A_bad_response_keeps_the_previous_copy()
    {
        var store = new ModelSpecsStore();
        store.TryUpdate(ModelsResponse());

        Assert.False(store.TryUpdate(ModelsResponse(status: 500, body: "oops")));
        Assert.Equal(2, store.Current!.Value.GetProperty("data").GetArrayLength());
    }

    [Fact]
    public void An_identical_copy_is_not_a_change_and_a_new_one_replaces_it()
    {
        var store = new ModelSpecsStore();
        Assert.True(store.TryUpdate(ModelsResponse()));
        Assert.False(store.TryUpdate(ModelsResponse()));

        Assert.True(store.TryUpdate(ModelsResponse(body: """{"data":[{"id":"claude-sonnet-5-5"}],"has_more":false}""")));
        var data = store.Current!.Value.GetProperty("data");
        Assert.Equal(1, data.GetArrayLength());
        Assert.Equal("claude-sonnet-5-5", data[0].GetProperty("id").GetString());
    }

    [Fact]
    public void Clearing_the_request_buffer_does_not_touch_it()
    {
        var requests = new RequestStore();
        var store = new ModelSpecsStore();
        var response = ModelsResponse();
        requests.Add(response);
        store.TryUpdate(response);

        requests.Clear();

        Assert.NotNull(store.Current);
    }

    [Fact]
    public void Serializes_with_the_api_field_names_under_the_hub_camel_case_policy()
    {
        // The hub uses camelCase for its own DTOs; a JsonElement is written as is, so the page
        // sees max_input_tokens, not maxInputTokens.
        var store = new ModelSpecsStore();
        store.TryUpdate(ModelsResponse());
        var json = JsonSerializer.Serialize(store.Current, CamelCase);

        Assert.Contains("\"max_input_tokens\":1000000", json);
        Assert.Contains("\"has_more\":false", json);
    }
}
