/* SmartRateFind partner offers, one list per industry. Source: owner's "Auto Data01.xlsx" (names + tracking
 * links, 2026-11-11) with descriptions/logos from the earlier TrueRateGuide offer files.
 *
 * Copy rules (Meta ad policy + FTC): no "guaranteed", no unattributed savings claims, no lines that assert
 * the reader's personal attributes ("are rebuilding credit"), partner claims attributed to the partner,
 * and each industry carries the disclosure it needs. Set paused:true to hide an offer without deleting it.
 */
export const VERTICALS = {
  "auto-insurance": {
    label: "Auto insurance",
    title: "Auto insurance offers",
    heading: "Compare auto insurance offers",
    intro: "The same cover can differ by hundreds of dollars a year between carriers. Each partner below shows its own quotes. It's free to compare and you don't have to buy anything.",
    disclosure: "Rates, coverage and savings are set by each insurer or partner and depend on your driving profile, vehicle and location. SmartRateFind is not an insurance company or agent.",
    offers: [
      { id: "fastinsurerates", name: "FastInsureRates", url: "https://fbt.smartratefind.com/m7DH9aKI", cta: "Compare Free Quotes",
        // two Spunkstats shortlinks for the same offer: a = Facebook / Meta ads (utm_content=a), b = WhatsApp (utm_content=b)
        urlWhatsapp: "https://fbt.smartratefind.com/OzefkFJA",
        // hosts the tracking link redirects through (checked 2026-11-19); landing pages pre-open connections to them
        warm: ["wetlandaerowillow.com", "no2ci5lis.com", "www.fastinsurerates.com"],
        monogram: "FR", badge: "Comparison site",
        tagline: "Answer a few quick questions and compare quotes from several insurers. Free, and you never have to buy.",
        features: ["One short form, then quotes from several insurers", "Free to compare, no obligation", "You buy from the insurer you pick, if any"],
        fine: "You continue on FastInsureRates' site. Quotes, coverage and eligibility are set by each insurer." },
      { id: "policyplug", name: "Policy Plug", url: "https://fbt.smartratefind.com/lewjCh9v", cta: "Compare Free Quotes",
        logo: "policyplug.png", tagline: "Free to compare · No obligation · Takes about 2 minutes" },
      { id: "libertymutual", name: "Liberty Mutual Car Insurance", url: "https://fbt.smartratefind.com/7HYwSLAi", cta: "Check My Rate",
        logo: "liberty-mutual.svg", tagline: "Only pay for the car insurance you actually need. A personalized quote takes about two minutes.",
        features: ["A free, personalized quote in about two minutes",
          "Customers who switched and reported savings saved $700 on average, according to Liberty Mutual",
          "Underwritten by Liberty Mutual Insurance Company"],
        fine: "Savings figure is Liberty Mutual's own national average for customers who switched and reported savings; individual savings vary." },
      { id: "compare", name: "Compare.com", url: "https://fbt.smartratefind.com/nfZUi8x7", paused: true,   // tracking link dead since 2026-11 (redirects to a parked domain)
        cta: "Compare Free Quotes",
        logo: "compare-com.png", tagline: "Comparing quotes is free, and you are never required to buy a policy.",
        features: ["One form, then quotes from several insurers",
          "Shopping for a quote does not affect your credit score, according to Compare.com",
          "You buy from the insurer you pick, not from Compare.com"] },
      { id: "autoquote", name: "AutoQuote Insurance", url: "https://fbt.smartratefind.com/b7kJGjQY", cta: "See Rates In My Area",
        monogram: "AQ", badge: "Comparison site",
        tagline: "Opens a list of insurers currently quoting in your area, with the rate each one is showing. Free to browse and nothing obliges you to buy.",
        fine: "This opens AutoQuote Insurance, a comparison marketplace. The insurers listed are chosen by its advertising system and change over time. Each insurer sets its own price, coverage and eligibility." },
    ],
  },
  "debt-relief": {
    label: "Debt relief",
    title: "Debt relief offers",
    heading: "Compare debt relief options",
    intro: "Programs that work with creditors on unsecured debt, such as credit cards. A free consultation explains the costs before you enroll.",
    disclosure: "Debt relief programs are not right for everyone and not all debts are eligible. Settlement can take 24 to 48 months, fees are charged only after a debt is settled, and settling debt can hurt your credit score and may have tax consequences. Results vary. SmartRateFind is not a debt relief provider and may be compensated when you request a consultation.",
    offers: [
      { id: "ndr", name: "National Debt Relief", url: "https://fbt.smartratefind.com/kOBwuZFj", cta: "Check If I Qualify",
        logo: "national-debt-relief.png", tagline: "Their team works with your creditors to settle enrolled debts for less than the full balance owed.",
        features: ["Programs typically take 24 to 48 months, according to National Debt Relief", "For $10,000 or more in unsecured debt", "One monthly program payment instead of several card bills"] },
      { id: "jgwent", name: "JG Wentworth Debt Relief", url: "https://fbt.smartratefind.com/l9bEkist", cta: "Get My Free Consultation",
        logo: "jg-wentworth.png", tagline: "Explore debt relief with JG Wentworth and see a plan for unsecured debt.",
        features: ["For $20,000 or more in unsecured debt such as credit cards", "One payment replaces several card bills while balances are negotiated", "Free consultation, no obligation to enroll"] },
      { id: "firstadvantage", name: "First Advantage Credit Card Debt Relief", url: "https://fbt.smartratefind.com/2qoO5De4", cta: "Check My Options",
        logo: "firstadvantage.png", tagline: "See which debt relief options may fit your total credit card debt.",
        features: ["Checking options does not affect your credit, according to First Advantage", "Confidential consultation", "A specialist reviews your options with you before you commit"] },
    ],
  },
  "auto-warranty": {
    label: "Auto warranty",
    title: "Auto warranty offers",
    heading: "Compare vehicle protection plans",
    intro: "Vehicle service contracts help with the cost of covered repairs after the factory warranty ends. Check what each plan covers and excludes.",
    disclosure: "Vehicle service contracts are not insurance or a manufacturer's warranty. Coverage, price, deductibles, exclusions and eligibility are set by each provider; read the contract before you buy. SmartRateFind may be compensated when you request a quote.",
    offers: [
      { id: "carshield", name: "CarShield", url: "https://fbt.smartratefind.com/ehRjDWmd", cta: "Get My CarShield Quote",
        logo: "carshield.png", tagline: "Plans for older, high-mileage cars.",
        features: ["Plans for vehicles up to 300,000 miles, according to CarShield", "Use any licensed repair shop", "24/7 roadside assistance"],
        fine: "You continue on CarShield's site. Coverage, price and eligibility are set by the provider." },
      { id: "endurance", name: "Endurance Auto Protection", url: "https://fbt.smartratefind.com/hxQGs04H", cta: "Get a Quote",
        logo: "endurance.png", tagline: "A vehicle protection plan can help with the cost of major repairs your auto insurance leaves out.",
        features: ["24/7 roadside assistance and a 30-day money-back guarantee, per Endurance", "Providing vehicle protection plans since 2006"] },
      { id: "vpusa", name: "Vehicle Protection USA", url: "https://fbt.smartratefind.com/wqFSQ3Dd", cta: "Check My Options",
        logo: "vehicleprotectionusa.png", tagline: "Free quote · No obligation",
        features: ["24-hour roadside assistance", "30-day money-back guarantee, per the provider", "Accepted at dealerships and by ASE-certified mechanics"] },
    ],
  },
  "home-improvement": {
    label: "Home improvement",
    title: "Home improvement offers",
    heading: "Compare home improvement quotes",
    intro: "Get free estimates from local, licensed installers and compare them before you decide.",
    disclosure: "Prices, financing and availability are set by each contractor or partner. SmartRateFind is not a contractor or lender and may be compensated when you request a quote.",
    offers: [
      { id: "roof", name: "Metal Roofing Innovations", url: "https://fbt.smartratefind.com/wMSR67Yz", cta: "Get My Free Quote",
        logo: "metal-roofing-innovations.png", tagline: "Free quote, no obligation.",
        features: ["Matched with local, licensed installers", "Compare several estimates in one place", "No credit check to request a quote"] },
    ],
  },
};

export function offerById(id) {
  for (const [vertical, v] of Object.entries(VERTICALS)) {
    const o = v.offers.find((x) => x.id === id && !x.paused);
    if (o) return { ...o, vertical };
  }
  return null;
}
