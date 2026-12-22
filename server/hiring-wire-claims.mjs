// What a Hiring Wire phrase may claim about its company, by word lists per
// language. The lists catch wording that contradicts the computed figures or
// speaks of something the figures do not measure; they cannot prove a phrase true.
import { WIRE_LOCALES, wireWords, wordPattern } from '../shared/hiring-wire-phrase.mjs';

// Never allowed: hires, staff, layoffs and company growth, which listings do not
// measure; records and what is usual, which two weeks cannot show; and time relative to the reader,
// because an edition can stay up for a second week. A return ("again", "back") is
// not either: the company may never have listed before.
const BANNED = {
  en: `hir(?:e|es|ed|ing) headcount* staff* layoff* lay_offs? laid cuts? cutting fir(?:ed|ing) sack* redundanc* dismiss* workforce* workers? employee* personnel recruit*
    downsiz* restructur* freeze* bankrupt* growth expansion expand* record*
    ever never as_always all_time* historic* unprecedented usual* unusual* normal* abnormal* average* typical* customar*
    again back return* resum* reappear* restart*
    today* yesterday* tomorrow* now current* recent* late(?:ly|st) this these last past next previous* prior ago before
    monday* tuesday* wednesday* thursday* friday* saturday* sunday* weekend*`,
  de: `*einstell* *stellenabbau* *abbau* *entlass* *kündig* *belegschaft* *personal* *mitarbeiter* *beschäftigt* *rekrut* kurzarbeit* *stellenstreich* streich* wachstum* *expan* *insolven* sparkurs* *struktur* *rekord*
    denn_je wie_je als_je eh_und_je seit_je* jemals nie niemals wie_immer allzeit* historisch* beispiellos* *üblich* *gewöhnlich* *gewohn* sonst normal* *durchschnitt* *typisch*
    wieder* erneut* zurückkehr* zurückgekehrt* rückkehr*
    heut* gestern* morgen* jetzt derzeit* aktuell* zuletzt neulich* kürzlich* momentan* bisher* zuvor dies* letzt* vorig* vorwoche* vergangen* nächst* kommend*
    (?:mon|diens|donners|frei|sams|sonn)tag* mittwoch* wochenende*`,
  fr: `embauch* débauch* recrut* licenci* effectifs? suppressions? plan_social salari* personnel* employé* croissance* expansion* *structur* gel faillite* renvo* record*
    jamais comme_toujours tous_les_temps historique* inédit* habitu* inhabitu* accoutum* coutume* usuel* ordinaire* normal* anormal* moyenn* typique*
    de_nouveau à_nouveau retour* repris* reprend* reprenn* revien* revenu*
    aujourd hier demain maintenant actuel* récent* récemment derni* précéd* prochain* passé* avant cette ces
    lundi* mardi* mercredi* jeudi* vendredi* samedi* dimanche* week_end`,
  it: `assun* licenzi* organic[oi] esuber* personale dipendent* reclut* tagli* crescita espansion* *struttur* falliment* cassa_integrazione record*
    mai come_sempre tutti_i_tempi storic[oaih]* inedit* solit[oaie] insolit* abitu* consuet* inconsuet* normal* anormal* di_norma medi[ae] tipic*
    di_nuovo ritorn* torna* ripres* riprend* ricompa*
    oggi ieri domani ora adesso attual* recent* quest* scors* ultim* prossim* precedent* passat* prima
    lunedì martedì mercoledì giovedì venerdì sabato domenica weekend`,
  es: `contrat* despid* plantilla* personal emplead* reclut* recort* crecimiento* expansi* *structur* quiebra* récord*
    nunca jamás (?:como|que)_siempre todos_los_tiempos históric* inédit* sin_precedent* habitual* inhabitual* acostumbr* costumbre* usual* inusual* normal* anormal* promedio* media típic*
    de_nuevo otra_vez vuelv* regres* reanud* reapar*
    hoy ayer mañana ahora actual* recient* est[ea] est[oa]s pasad* últim* próxim* anterior* previ[oa]s? antes
    lunes martes miércoles jueves viernes sábado* domingo* fin_de_semana`,
};
// Claims allowed only when the figures bear them out. They are read in this
// order and removed once found, so "le plus" is not also read as "plus".
const CLAIMS = {
  majority: {
    en: 'most', de: 'die_meisten mehrzahl mehrheit großteil', fr: 'la_plupart la_majorité l_essentiel', it: 'maggior_parte maggioranza', es: 'mayoría mayor_parte',
  },
  most: {
    en: 'the_most busiest top tops topped highest largest biggest lead leads leading leader more_than_any* ahead_of',
    de: 'am_meisten spitze* spitzenreiter* führ* anführ* höchst* größt* aktivst* mehr_als_all*',
    fr: '(?:le|la|les)_plus en_tête meneu* domin* plus_que_t?ou[st]*',
    it: '(?:il|la|i|le|gli)_maggior* maggior_numero (?:il|la|i|le)_più bacheca_più in_testa in_cima guida primat* più_di_tutt*',
    es: '(?:el|la|los|las|lo)_más (?:el|la|los|las)_mayor* mayor_número mayor_cantidad tablón_más a_la_cabeza lider* más_que_*',
  },
  down: {
    en: 'fewer less fall* fell drop* declin* decreas* down downturn lower* slow* dip dips dipped quieter calmer cool* ease* easing shrink* shrank slump* slid* retreat* weak* reduc* thin(?:s|ned|ning|ner) taper* tail_off tails_off subsid* dry dries dried drying tumbl* plung* plummet* sag* sink* sank sunk collaps* evaporat* vanish* dwindl* fad(?:e|es|ed|ing) stall* wan(?:e|es|ed|ing) ebb* contract*',
    de: 'weniger* sink* sank* gesunken *rückgang* zurück* abnahme* nimmt_ab nehmen_ab lässt_nach lassen_nach nachlass* fällt fallen* ruhigere* wird_ruhiger werden_ruhiger geringer* niedriger* abwärts* *verlangsam* minus abflau* flaut_ab flauen_ab flauer* langsamer* abkühl* *schwäch* reduzier* *schrumpf* versieg* einbruch* *brech*_ein bricht_ein brechen_ein *stürz* *sturz* *schwind* stock(?:t|en) bröckel* dünner*',
    fr: 'plus_(?:calme|lent|faible|bas|basse|rare|tranquille)s? moins baiss* recul* diminu* ralenti* repli* chut* tomb* faibli* rédui* réduc* décl* effondr* tari* fond fondent rétréci* plong* dégringol* essouffl* dispar* s_épuis*',
    it: 'più_(?:tranquill|calm|lent|bass|debol|rar|fiacc)* meno cal[oai] calano diminu* diminuzione scend* sces* rallent* ribass* flession* ridu* frena* in_calo croll* prosciug* precipit* assottigl* svan* esaur* contra(?:e|gg)*',
    es: 'más_(?:tranquil|calmad|lent|baj|débil|floj|escas)* menos baj[aeo]n? bajada* ca(?:e|en|er|ída|ídas) descen* disminu* ralent* reduc* retroce* desaceler* afloj* desplom* hund* sec(?:a|an|ó)? agot* encog* desvanec* mengu* merm* contra(?:e|en|cción)',
  },
  up: {
    en: 'more rise* rising rose up upturn* uptick* increas* higher climb* jump* surg* soar* grow* grew gain* pick(?:s|ing|ed)?_up acceler* busier livelier boost* rebound* swell* ramp* boom* take_off takes_off heat_up heats_up',
    de: 'mehr *steig* *stieg* *anstieg* zunahme* zunehm* nimmt_zu nehmen_zu zuwachs* erhöh* höher* wächst wachs* aufwärts* aufschwung* zieht_an ziehen_an lebhafter* belebt* legt_zu legen_zu plus',
    fr: 'plus davantage hausse* augment* progress* mont(?:e|ent|ée|ées) accél* accroi* bond bondi* grimp* rebond* gagn* s_anim* intensifi*',
    it: 'più aument* cresc* sal(?:e|gono|ita|ite) rialz* maggior* increment* acceler* balz* intensific*',
    es: 'más aument* sub(?:e|en|ida|idas|ir) crec* alza* increment* mayor* aceler* repunt* intensific* anima*',
  },
  steady: {
    en: 'steady steadi* unchanged stable stabl* same flat hold(?:s|ing)?_level constant* as_many',
    de: 'stabil* gleich* unverändert* konstant* stetig* beständig* genauso ebenso',
    fr: 'stable* stabil* inchangé* constant* autant même*', it: 'stabil* invariat* costant* stess* ugual* altrettant*',
    es: 'estable* estabil* constant* igual* mism* mantien* sin_cambios tantas? tantos',
  },
  afterQuiet: {
    en: 'after', de: 'nach', fr: 'après', it: 'dopo', es: 'tras después',
  },
  everyDay: {
    en: 'every_day each_day daily', de: 'jede[nmrs]?_tag* täglich* tagtäglich*', fr: 'chaque_jour tous_les_jours quotidien* jour_après_jour', it: 'ogni_giorno tutti_i_giorni quotidian* giornalier*', es: 'cada_día todos_los_días diari* a_diario',
  },
  oneDay: {
    en: 'single_day at_once', de: 'einem_tag einem_einzigen_tag einzigen_tag auf_einmal auf_einen_schlag', fr: 'seul_jour seule_journée un_jour d_un_coup d_un_seul_coup', it: 'solo_giorno un_giorno tutti_insieme in_un_colpo', es: 'solo_día un_día de_golpe a_la_vez',
  },
};
const patterns = (words) => Object.fromEntries(WIRE_LOCALES.map((locale) => [locale, wordPattern(words[locale])]));
const banned = patterns(BANNED);
const claims = Object.entries(CLAIMS).map(([name, words]) => [name, patterns(words)]);

// The claims of which each metric's phrase must make one, so that wording the
// lists do not know cannot stand on its own.
const REQUIRED = {
  increase: ['up'], decrease: ['down'], steady: ['steady'], new_activity: ['afterQuiet'], most_listings: ['most', 'majority'], one_day: ['oneDay'], every_day: ['everyDay'],
};
// metric: the one the phrase is about; metrics: all those true for the company;
// direction: 1, 0 or -1, as the strip shows it.
export function claimsHold(phrase, locale, { metric, metrics, direction }) {
  let text = wireWords(phrase);
  const found = new Set();
  if (banned[locale].test(text)) return false;
  const allowed = { up: direction > 0, down: direction < 0, steady: direction === 0, most: metrics.includes('most_listings'),
    majority: metrics.includes('most_listings') || metrics.includes('one_day'), afterQuiet: metrics.includes('new_activity'), everyDay: metrics.includes('every_day'), oneDay: metrics.includes('one_day') };
  for (const [name, pattern] of claims) {
    // "the most" is the stronger claim, not a majority.
    if (name === 'majority' && locale === 'en' && / ?the most(?= |$)/u.test(text)) continue;
    while (pattern[locale].test(text)) {
      if (!allowed[name]) return false;
      found.add(name);
      text = text.replace(pattern[locale], ' |');
    }
  }
  return REQUIRED[metric].some((name) => found.has(name));
}
