using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using HookAgent;

namespace CodingAgentExplorer.Tests;

/// <summary>HookAgent uses this check to exit at once when the dashboard is not running.</summary>
public class PortCheckTests
{
    [Theory]
    [InlineData("127.0.0.1")]
    [InlineData("::1")]
    [InlineData("0.0.0.0")]
    [InlineData("::")]
    public void Sees_a_real_listener_open_and_close(string address)
    {
        using var listener = new TcpListener(IPAddress.Parse(address), 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;

        Assert.True(PortCheck.IsListening(port));

        listener.Stop();
        Assert.False(PortCheck.IsListening(port));
    }

    [Fact]
    public void A_listener_on_another_port_does_not_count() =>
        Assert.False(PortCheck.IsListening(5000, () => [new IPEndPoint(IPAddress.Loopback, 5001)]));

    [Fact]
    public void No_listeners_means_not_listening() =>
        Assert.False(PortCheck.IsListening(5000, () => []));

    [Fact]
    public void A_check_that_fails_counts_as_listening() =>
        Assert.True(PortCheck.IsListening(5000, () => throw new NetworkInformationException()));
}
