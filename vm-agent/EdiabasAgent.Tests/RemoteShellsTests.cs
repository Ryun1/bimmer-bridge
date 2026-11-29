using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>/health's <c>remoteShells</c>: which remote shells are among the running processes.</summary>
public class RemoteShellsTests
{
    [Fact]
    public void ProcessNames_AreSshd()
    {
        Assert.Equal(["sshd"], RemoteShells.ProcessNames);
    }

    [Fact]
    public void Among_IgnoresCaseAndExe_AndNamesEachOnce()
    {
        Assert.Equal(["sshd"], RemoteShells.Among(["svchost", "SSHD.exe", "sshd"]));
    }

    [Fact]
    public void Among_NoShell_IsEmpty()
    {
        Assert.Empty(RemoteShells.Among(["explorer"]));
        Assert.Empty(RemoteShells.Among([]));
    }

    [Theory]
    [InlineData("sshd-session")]
    [InlineData("xsshd")]
    [InlineData("sshd.exe.exe")]
    [InlineData("ssh")]
    public void Among_OnlyTheWholeName(string name)
    {
        Assert.Empty(RemoteShells.Among([name]));
    }
}
