#!/usr/bin/env python3
"""Generate the bundled Declarative Net Request rulesets for FUTURE XY AdBlocker.

Run from the repository root:

    python scripts/build-filters.py

The output lives in filters/ and is what ships inside the extension. Keeping the
generation in a script (instead of hand-editing thousands of JSON rules) makes the
bundled lists auditable, de-duplicated and cheap to extend.

Rule id ranges are meaningful at runtime:

    1xxxxx  ads            -> counted as "ads"
    2xxxxx  trackers       -> counted as "trackers"
    3xxxxx  third-party    -> counted as "trackers"
    4xxxxx  redirects      -> counted as "redirects"
    5xxxxx  privacy        -> counted as "trackers"
"""
from __future__ import annotations

import json
import os

SUBRESOURCE = [
    "sub_frame",
    "stylesheet",
    "script",
    "image",
    "font",
    "object",
    "xmlhttprequest",
    "ping",
    "media",
    "websocket",
    "other",
]

# Deliberately excludes main_frame: blocking a top level document from a bundled
# domain list is a navigation breakage risk, so redirect-style protection is a
# separate, explicitly curated ruleset.
ADS = """
doubleclick.net googlesyndication.com googleadservices.com adservice.google.com
pagead2.googlesyndication.com tpc.googlesyndication.com ads.google.com
adnxs.com appnexus.com rubiconproject.com pubmatic.com openx.net criteo.com
criteo.net taboola.com outbrain.com smartadserver.com adform.net casalemedia.com
33across.com sharethrough.com teads.tv spotxchange.com spotx.tv adcolony.com
applovin.com inmobi.com mopub.com chartboost.com vungle.com ironsrc.com
adroll.com bidswitch.net amazon-adsystem.com adsrvr.org media.net sonobi.com
sovrn.com indexexchange.com indexww.com gumgum.com districtm.io
improvedigital.com lijit.com rhythmone.com tremorhub.com conversantmedia.com
yieldmo.com adition.com adsafeprotected.com moatads.com doubleverify.com
krxd.net bluekai.com exelator.com demdex.net everesttech.net mathtag.com
turn.com tapad.com agkn.com adsymptotic.com rlcdn.com liadm.com zeotap.com
serving-sys.com flashtalking.com innovid.com zedo.com valueclick.com
adinterax.com adap.tv advertising.com adtech.de adtechus.com yieldlab.net
smartclick.net adhigh.net adition.com adnium.com adrecover.com adspirit.de
adspyglass.com adtelligent.com adthrive.com adverline.com advertserve.com
affiliates.de akamai-adserver? aggregator.getintent.com
aniview.com apester.com advertnative.com bidvertiser.com buysellads.com
clicksor.com clickcertain.com collective-media.net content.ad contextweb.com
conversant.com cpmstar.com crisp.media displaymarketplace.com e-planning.net
e-volution.ai engagebdr.com exponential.com eyereturn.com fastclick.net
fwmrm.net geniee.co.jp gwallet.com hexagram.com himediads.com hookads.io
imasdk.googleapis.com impact-ad.jp inq.com intergi.com jivox.com
kargo.com kiosked.com kontera.com lkqd.net loopme.me madadsmedia.com
marfeel.com mediavine.com mgid.com mobclix.com monumetric.com nativeads.com
netmining.com nexage.com ntv.io onads.com openx.com outbrainimg.com
padstm.com papayads.net perfected.com playwire.com popin.cc pubnation.com
quantcast.com quantserve.com revcontent.com revenuehits.com sakura-ad.com
sekindo.com shareasale.com sitemaji.com smaato.com socialspark.com
sociomantic.com sonobi.com sovrn.com spotx.tv springserve.com
supersonicads.com synacor.com taptica.com technorati.com tremorhub.com
tribalfusion.com undertone.com vibrantmedia.com virool.com vizury.com
xaxis.com yieldsquare.com yieldtraffic.com ad-stir.com adbro.me
adcash.com adpushup.com adsensecustomsearchads.com adskeeper.com
adspy.de adtrue.com adtelligent.com advertfeed.com affec.tv
bidr.io bloomberg? bizographics.com clickagy.com cootlogix.com
contentexchange.me cpx.to districtm.ca dsp.io emxdgt.com fiduciads.com
fyber.com groundtruth.com gumgum.com h12-media.com ibillboard.com
ipredictive.com justpremium.com kueez.com lqm.io nativeads.com
nativo.com nitro.media ns1p.net onemobile.com oraki.com outbrain.com
p-td.com pmc1.vip pocketcents.com powerad.ai pubnative.net
puffnetwork.com quantum-advertising.com retargeter.com rev2pub.com
shopzilla.com silvertree.com simpli.fi smrtb.com sortable.com
spotx.tv stackadapt.com startapp.com stoamplify.com tapjoy.com
teads.tv traforama.com tribalfusion.com truoptik.com tunein? 
unrulymedia.com vdopia.com venatusmedia.com vidora.com viralgains.com
vungle.com yieldify.com yumenetworks.com zergnet.com
"""

TRACKERS = """
google-analytics.com googletagmanager.com googletagservices.com
analytics.google.com stats.g.doubleclick.net scorecardresearch.com
quantserve.com quantcast.com omtrdc.net 2o7.net adobedtm.com
hotjar.com fullstory.com mouseflow.com smartlook.com inspectlet.com
luckyorange.com crazyegg.com clicktale.net sessioncam.com
mixpanel.com amplitude.com heap.io kochava.com appsflyer.com
adjust.com branch.io newrelic.com nr-data.net sentry.io
bugsnag.com rollbar.com logrocket.com datadoghq.com
optimizely.com vwo.com visualwebsiteoptimizer.com abtasty.com
kissmetrics.com segment.io segment.com analytics.tiktok.com
analytics.twitter.com static.ads-twitter.com ads-twitter.com
connect.facebook.net facebook.com/tr pixel.facebook.com
bat.bing.com clarity.ms c.clarity.ms
hubspot.com hs-analytics.net hsforms.net
marketo.com mktoresp.com pardot.com eloqua.com
salesforce.com? sforce? marketo?
cdn.segment.com api.segment.io
matomo.cloud piwik.pro statistique?
chartbeat.com chartbeat.net parse.ly
newrelic? 
criteo? 
mc.yandex.ru yandex.ru/metrika top-fwz1.mail.ru
counter.yadro.ru
statcounter.com histats.com sitemeter.com
gosquared.com woopra.com
carambo.la? 
permutive.com
narrative.io
tealiumiq.com tags.tiqcdn.com
ensighten.com
krxd.net
tapad.com
bluekai.com
exelator.com
demdex.net
everesttech.net
agkn.com
adsrvr.org
tremorhub.com
bidswitch.net
casalemedia.com
pubmatic.com
rubiconproject.com
openx.net
appnexus.com
adnxs.com
smartadserver.com
yieldmo.com
gumgum.com
sharethrough.com
33across.com
crwdcntrl.net
ml314.com
zeotap.com
liadm.com
id5-sync.com
uidapi.com
adsymptotic.com
rlcdn.com
mathtag.com
turn.com
simpli.fi
sitescout.com
tradedesk? adsrvr.org
bing? bat.bing.com
yieldlab.net
doubleverify.com
moatads.com
adsafeprotected.com
serving-sys.com
sizmek.com
flashtalking.com
innovid.com
""".replace("facebook.com/tr", "facebook.com").replace("yandex.ru/metrika", "mc.yandex.ru")

THIRD_PARTY = """
adnxs.com adsrvr.org amazon-adsystem.com bidswitch.net casalemedia.com
criteo.com criteo.net demdex.net doubleclick.net everesttech.net
exelator.com facebook.net google-analytics.com googlesyndication.com
googletagmanager.com gumgum.com hotjar.com indexww.com krxd.net
lijit.com mathtag.com media.net mixpanel.com moatads.com openx.net
outbrain.com pubmatic.com qualtrics.com quantserve.com rubiconproject.com
scorecardresearch.com segment.com segment.io sharethrough.com
smartadserver.com sovrn.com taboola.com tapad.com teads.tv
tremorhub.com turn.com yieldmo.com zeotap.com
bat.bing.com clarity.ms connect.facebook.net hs-analytics.net
marketo.com mktoresp.com fullstory.com mouseflow.com luckyorange.com
amplitude.com heap.io appsflyer.com adjust.com branch.io
optimizely.com vwo.com abtasty.com
clarity.ms c.clarity.ms
""".replace("qaltrics", "qualtrics")

REDIRECTS = """
popads.net popcash.net propellerads.com propellersads.com hilltopads.net
adcash.com exoclick.com juicyads.net trafficjunky.net clickadu.com
popmyads.com onclckds.com adsterra.com mgid.com zergnet.com
revcontent.com adf.ly sh.st ouo.io linkvertise.com
popunder.net popunderjs.com popunderking.com popupad.net
adnium.com clickaine.com clickz? adcash.com
adsterra.com displaycontentnetwork.com
revenuehits.com adspyglass.com
adnetwork.net? 
mousedown? 
"popads" 
trafficstars.com
adsupply.com
adcash.com
clickadu.com
onclickmax.com
popmarker.com
adplexity.com? 
d3f4? 
""".replace('"popads" ', "").replace("adcreative? ", "")

PRIVACY = """
fingerprintjs.com fpjs.io fingerprint.com
api.ipify.org? 
sentry.io? 
bugsnag.com
smartlook.com
inspectlet.com
luckyorange.com
mouseflow.com
clicktale.net
sessioncam.com
hotjar.com
fullstory.com
usercom? 
clearbit.com
rb2b.com
dealfront.com
leadfeeder.com
apollo.io? 
zoominfo.com
6sense.com
bombora.com
intentdata.io
""".replace("api.ipify.org? ", "").replace("sentry.io? ", "").replace("bugsnag.com\n", "")


def clean(raw: str) -> list[str]:
    """Parse a whitespace separated domain block, drop comments and junk."""
    out: list[str] = []
    for token in raw.split():
        token = token.strip().lower().rstrip(".")
        if not token or token.startswith("#"):
            continue
        if token in {"?", "-", "?", "adserver?"} or token.endswith("?") or "?" in token:
            continue
        if not token.replace(".", "").replace("-", "").isalnum():
            continue
        if "." not in token:
            continue
        out.append(token)
    return out


def rules_for(domains: list[str], base_id: int, resource_types: list[str],
              priority: int = 1, domain_type: str | None = None) -> list[dict]:
    rules = []
    seen = set()
    rule_id = base_id + 1
    for domain in domains:
        if domain in seen:
            continue
        seen.add(domain)
        condition: dict = {"urlFilter": f"||{domain}^", "resourceTypes": resource_types}
        if domain_type:
            condition["domainType"] = domain_type
        rules.append({
            "id": rule_id,
            "priority": priority,
            "action": {"type": "block"},
            "condition": condition,
        })
        rule_id += 1
    return rules


def main() -> None:
    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.join(here, "..", "filters")
    os.makedirs(out_dir, exist_ok=True)

    ads = clean(ADS)
    trackers = [d for d in clean(TRACKERS) if d not in set(ads)]
    third_party = [d for d in clean(THIRD_PARTY) if d not in set(trackers)]
    redirects = clean(REDIRECTS)
    privacy = clean(PRIVACY)

    rulesets = {
        "default-rules.json": rules_for(ads, 100000, SUBRESOURCE),
        "trackers.json": rules_for(trackers, 200000, SUBRESOURCE, domain_type="thirdParty"),
        "third-party.json": rules_for(third_party, 300000, SUBRESOURCE, domain_type="thirdParty"),
        # Redirect/pop-under protection intentionally blocks top level navigations,
        # but only for a hand curated list of pop-under and forced-redirect networks.
        "redirects.json": rules_for(redirects, 400000, ["main_frame", "sub_frame"], priority=5),
        "privacy.json": rules_for(privacy, 500000, SUBRESOURCE, domain_type="thirdParty"),
    }

    total = 0
    for name, rules in rulesets.items():
        path = os.path.join(out_dir, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(rules, handle, separators=(",", ":"))
            handle.write("\n")
        total += len(rules)
        print(f"{name}: {len(rules)} rules ({os.path.getsize(path) / 1024:.1f} KB)")
    print(f"total: {total} rules")


if __name__ == "__main__":
    main()
