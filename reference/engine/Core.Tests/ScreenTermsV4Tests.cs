using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>Policy version 4 screen terms (D8): switching and triggering words. The Mac does not
/// screen, so the screen-text cases live here and not in policy-cases.json.</summary>
public class ScreenTermsV4Tests
{
    private static CommentScreen Embedded() =>
        new(JobPolicy.Embedded.ScreenTerms, JobPolicy.Embedded.ScreenIgnore, []);

    [Theory]
    [InlineData("Schaltet Relais ein", false)]
    [InlineData("Ausloesen Airbag Test", false)]
    [InlineData("Status Schalter lesen", true)]
    [InlineData("Einschalten der Beleuchtung", false)]
    [InlineData("Ausschalten der Pumpe", false)]
    [InlineData("Umschalten der Betriebsart", false)]
    [InlineData("Auslösen des Tests", false)]
    [InlineData("Trigger fuer Messung", false)]
    [InlineData("Klappe oeffnen", false)]
    [InlineData("Klappe öffnen", false)]
    public void NewTerms(string description, bool passes) =>
        Assert.Equal(passes, Embedded().Screen(description).Passed);
}
