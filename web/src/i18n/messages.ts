// Interface copy only. Source job text and user queries never pass through this catalogue.
import { dailyResetTime, type InterfaceLocale } from './locales.ts';

export const messages = {
  "UNKNOWN": ["UNBEKANNT", "INCONNU", "SCONOSCIUTO", "DESCONOCIDO"],
  "Hiring countries are unknown.": ["Die Länder mit offenen Stellen sind unbekannt.", "Les pays de recrutement sont inconnus.", "I paesi di assunzione sono sconosciuti.", "Se desconocen los países de contratación."],
  "Drag or scroll to rotate.": ["Zum Drehen ziehen oder scrollen.", "Faites glisser ou défiler pour tourner.", "Trascina o scorri per ruotare.", "Arrastra o desplázate para girar."],
  "Use arrow keys to rotate and Home to reset. On touch screens, drag horizontally to rotate or vertically to scroll the page. Scrolling over the globe also scrolls the page. Browser zoom stays available.": ["Mit den Pfeiltasten drehen, mit Pos1 zurücksetzen. Auf Touchscreens horizontal ziehen, um zu drehen, oder vertikal, um die Seite zu scrollen. Scrollen über dem Globus scrollt auch die Seite. Der Browser-Zoom bleibt verfügbar.", "Utilisez les flèches pour tourner et Début pour réinitialiser. Sur écran tactile, glissez horizontalement pour tourner ou verticalement pour faire défiler la page. Faire défiler sur le globe fait aussi défiler la page. Le zoom du navigateur reste disponible.", "Usa le frecce per ruotare e Home per ripristinare. Sugli schermi tattili, trascina in orizzontale per ruotare o in verticale per scorrere la pagina. Scorrere sul globo fa scorrere anche la pagina. Lo zoom del browser resta disponibile.", "Usa las flechas para girar e Inicio para restablecer. En pantallas táctiles, arrastra horizontalmente para girar o verticalmente para desplazar la página. Desplazarse sobre el globo también desplaza la página. El zoom del navegador sigue disponible."],
  "Reset view": ["Ansicht zurücksetzen", "Réinitialiser la vue", "Ripristina vista", "Restablecer vista"],
  "Neutral world globe": ["Neutraler Globus", "Globe terrestre neutre", "Globo terrestre neutro", "Globo terrestre neutro"],
  "Hiring country globe": ["Globus der Länder mit Stellenanzeigen", "Globe des pays avec des offres", "Globo dei paesi con annunci", "Globo de países con ofertas"],
  "Countries in recent listings": ["Länder in aktuellen Stellenanzeigen", "Pays mentionnés dans les offres récentes", "Paesi indicati negli annunci recenti", "Países indicados en las ofertas recientes"],
  "Country locations identified for {known} of {total} recent listings.": ["Für {known} von {total} aktuellen Stellenanzeigen ist ein Land bekannt.", "Un pays a été identifié pour {known} des {total} offres récentes.", "È stato identificato un paese per {known} dei {total} annunci recenti.", "Se identificó un país para {known} de las {total} ofertas recientes."],
  "Follow": ["Folgen", "Suivre", "Segui", "Seguir"],
  "Follow {company}": ["{company} folgen", "Suivre {company}", "Segui {company}", "Seguir {company}"],
  "Unfollow {company}": ["{company} entfolgen", "Ne plus suivre {company}", "Non seguire più {company}", "Dejar de seguir {company}"],
  "Reload follows": ["Neu laden", "Recharger les abonnements", "Ricarica le aziende seguite", "Recargar empresas seguidas"],
  "Company follows are unavailable. Reload follows to try again.": ["Die Unternehmen, denen du folgst, sind nicht verfügbar. Lade sie neu, um es noch einmal zu versuchen.", "Les abonnements sont indisponibles. Rechargez-les pour réessayer.", "Le aziende seguite non sono disponibili. Ricaricale per riprovare.", "Las empresas seguidas no están disponibles. Recárgalas para reintentarlo."],
  "The follow change could not be confirmed. Reload follows before trying again.": ["Die Änderung konnte nicht bestätigt werden. Lade die Liste neu, bevor du es noch einmal versuchst.", "La modification de l’abonnement n’a pas pu être confirmée. Rechargez les abonnements avant de réessayer.", "Non è stato possibile confermare la modifica. Ricarica le aziende seguite prima di riprovare.", "No se pudo confirmar el cambio. Recarga las empresas seguidas antes de reintentarlo."],
  "Followed only": ["Nur Unternehmen, denen ich folge", "Suivies seulement", "Solo seguite", "Solo seguidas"],
  "Unsaved options reset on reload or sign-out.": ["Ungespeicherte Optionen werden beim Neuladen oder Abmelden zurückgesetzt.", "Les options non enregistrées sont réinitialisées au rechargement ou à la déconnexion.", "Le opzioni non salvate si azzerano ricaricando la pagina o uscendo.", "Las opciones sin guardar se restablecen al recargar o cerrar sesión."],
  "Followed searches could not be refreshed.": ["Die Suchen für Unternehmen, denen du folgst, konnten nicht aktualisiert werden.", "Les recherches d’entreprises suivies n’ont pas pu être actualisées.", "Non è stato possibile aggiornare le ricerche delle aziende seguite.", "No se pudieron actualizar las búsquedas de empresas seguidas."],
  "Search option changes could not be confirmed. Review the saved choices before trying again.": ["Die Änderung der Suchoptionen konnte nicht bestätigt werden. Prüfe die gespeicherte Auswahl vor einem erneuten Versuch.", "La modification des options de recherche n’a pas pu être confirmée. Examinez les choix enregistrés avant de réessayer.", "Non è stato possibile confermare le modifiche alle opzioni di ricerca. Rivedi le scelte salvate prima di riprovare.", "No se pudieron confirmar los cambios en las opciones de búsqueda. Revisa las opciones guardadas antes de reintentarlo."],

  "Review saved choices": ["Gespeicherte Auswahl prüfen", "Examiner les choix enregistrés", "Rivedi le scelte salvate", "Revisar las opciones guardadas"],
  "Cancel": ["Abbrechen", "Annuler", "Annulla", "Cancelar"],
  "Posting languages": ["Sprachen der Stellenanzeigen", "Langues des offres", "Lingue degli annunci", "Idiomas de las ofertas"],
  "Posting languages.": ["Sprachen der Stellenanzeigen.", "Langues des offres.", "Lingue degli annunci.", "Idiomas de las ofertas."],
  "Choose as many as you like. A posting only needs to match one.": ["Wähle beliebig viele Sprachen. Eine Übereinstimmung genügt.", "Choisissez autant de langues que vous voulez. Il suffit que l’offre corresponde à l’une d’elles.", "Scegli tutte le lingue che vuoi. Basta che l’annuncio corrisponda a una.", "Elige tantos idiomas como quieras. Basta con que la oferta coincida con uno."],
  "Search by name or language code": ["Nach Name oder Sprachcode suchen", "Rechercher par nom ou code de langue", "Cerca per nome o codice della lingua", "Buscar por nombre o código de idioma"],
  "Remove language: {language}": ["Sprache entfernen: {language}", "Retirer la langue : {language}", "Rimuovi la lingua: {language}", "Quitar idioma: {language}"],
  "No languages found. Try another name or code.": ["Keine Sprache gefunden. Versuche einen anderen Namen oder Code.", "Aucune langue trouvée. Essayez un autre nom ou code.", "Nessuna lingua trovata. Prova un altro nome o codice.", "No se encontraron idiomas. Prueba otro nombre o código."],
  "Show more languages": ["Weitere Sprachen anzeigen", "Afficher plus de langues", "Mostra altre lingue", "Mostrar más idiomas"],
  "Loading languages…": ["Sprachen werden geladen…", "Chargement des langues…", "Caricamento delle lingue…", "Cargando idiomas…"],
  "Could not load languages.": ["Sprachen konnten nicht geladen werden.", "Impossible de charger les langues.", "Impossibile caricare le lingue.", "No se pudieron cargar los idiomas."],
  "Cancel language selection": ["Sprachauswahl abbrechen", "Annuler la sélection des langues", "Annulla la selezione delle lingue", "Cancelar selección de idiomas"],
  "Done": ["Fertig", "Terminé", "Fatto", "Listo"],
  "Any language": ["Alle Sprachen", "Toutes les langues", "Qualsiasi lingua", "Cualquier idioma"],
  "{count} selected": ["{count} ausgewählt", "Sélection : {count}", "Selezionate: {count}", "Seleccionados: {count}"],
  "Loading posting languages…": ["Sprachen der Stellenanzeigen werden geladen…", "Chargement des langues des offres…", "Caricamento delle lingue degli annunci…", "Cargando idiomas de las ofertas…"],
  "Posting language options are unavailable.": ["Die Auswahl der Sprachen der Stellenanzeigen ist nicht verfügbar.", "La sélection des langues des offres est indisponible.", "La selezione delle lingue degli annunci non è disponibile.", "La selección de idiomas de las ofertas no está disponible."],
  "SEARCH OPTIONS": ["SUCHOPTIONEN", "OPTIONS DE RECHERCHE", "OPZIONI DI RICERCA", "OPCIONES DE BÚSQUEDA"],
  "For a new search, language choices stay in this page until you submit Search. Reloading or signing in clears these unsaved choices.": ["Bei einer neuen Suche bleibt die Sprachauswahl auf dieser Seite, bis du die Suche sendest. Neuladen oder Anmelden löscht diese ungespeicherte Auswahl.", "Pour une nouvelle recherche, les langues restent sur cette page jusqu’à son envoi. Recharger la page ou se connecter efface ces choix non enregistrés.", "Per una nuova ricerca, le lingue restano in questa pagina fino all’invio. Ricaricare la pagina o accedere cancella le scelte non salvate.", "En una nueva búsqueda, los idiomas permanecen en esta página hasta que la envíes. Recargar o iniciar sesión borra estas opciones sin guardar."],
  "Find a language": ["Sprache finden", "Trouver une langue", "Cerca una lingua", "Buscar un idioma"],
  "Search options saved.": ["Suchoptionen gespeichert.", "Options de recherche enregistrées.", "Opzioni di ricerca salvate.", "Opciones de búsqueda guardadas."],
  "Posting language changes could not be confirmed. Review the saved choices before trying again.": ["Die Änderung der Sprachen der Stellenanzeigen konnte nicht bestätigt werden. Prüfe die gespeicherte Auswahl vor einem erneuten Versuch.", "La modification des langues des offres n’a pas pu être confirmée. Examinez les choix enregistrés avant de réessayer.", "Non è stato possibile confermare le modifiche alle lingue degli annunci. Rivedi le scelte salvate prima di riprovare.", "No se pudieron confirmar los cambios en los idiomas de las ofertas. Revisa las opciones guardadas antes de reintentarlo."],
  "Saving…": ["Wird gespeichert…", "Enregistrement…", "Salvataggio…", "Guardando…"],

  "Connecting live results…": ["Live-Ergebnisse werden verbunden…", "Connexion aux résultats en direct…", "Connessione ai risultati in tempo reale…", "Conectando los resultados en directo…"],
  "Live results connected.": ["Live-Ergebnisse verbunden.", "Résultats en direct connectés.", "Risultati in tempo reale connessi.", "Resultados en directo conectados."],
  "Live results paused. Check again to reconnect.": ["Live-Ergebnisse pausiert. Prüfe erneut, um die Verbindung herzustellen.", "Résultats en direct en pause. Vérifiez à nouveau pour rétablir la connexion.", "Risultati in tempo reale in pausa. Controlla di nuovo per riconnetterti.", "Resultados en directo en pausa. Comprueba de nuevo para reconectar."],
  "{count} more matching position added.": ["{count} weitere passende Stelle hinzugefügt.", "{count} autre offre correspondante ajoutée.", "{count} altra posizione corrispondente aggiunta.", "Se añadió {count} oferta coincidente más."],
  "{count} more matching positions added.": ["{count} weitere passende Stellen hinzugefügt.", "{count} autres offres correspondantes ajoutées.", "Altre {count} posizioni corrispondenti aggiunte.", "Se añadieron {count} ofertas coincidentes más."],
  "{count} new matching position added.": ["{count} neue passende Stelle hinzugefügt.", "{count} nouvelle offre correspondante ajoutée.", "{count} nuova posizione corrispondente aggiunta.", "Se añadió {count} nueva oferta coincidente."],
  "{count} new matching positions added.": ["{count} neue passende Stellen hinzugefügt.", "{count} nouvelles offres correspondantes ajoutées.", "{count} nuove posizioni corrispondenti aggiunte.", "Se añadieron {count} nuevas ofertas coincidentes."],
  "{count} new ↑": ["{count} neu ↑", "Nouveautés : {count} ↑", "Novità: {count} ↑", "Novedades: {count} ↑"],
  "Last checked": ["Zuletzt geprüft", "Dernière vérification", "Ultima verifica", "Última comprobación"],
  "A listing can report more than one workplace mode.": ["Eine Anzeige kann mehrere Arbeitsmodelle nennen.", "Une offre peut indiquer plusieurs modes de travail.", "Un annuncio può indicare più modalità di lavoro.", "Una oferta puede indicar varias modalidades de trabajo."],
  "{stated} specified · {unknown} not specified": ["{stated} mit Angabe · {unknown} ohne Angabe", "Renseignées : {stated} · non renseignées : {unknown}", "{stated} con indicazione · {unknown} senza indicazione", "{stated} con datos · {unknown} sin datos"],
  "{labelled} labelled · {unknown} unlabelled": ["{labelled} zugeordnet · {unknown} ohne Zuordnung", "Catégorisées : {labelled} · sans catégorie : {unknown}", "{labelled} con categoria · {unknown} senza categoria", "{labelled} con categoría · {unknown} sin categoría"],
  "Your searches without an account no longer exist. Reconnect to start a new search.": ["Deine Suchen ohne Konto gibt es nicht mehr. Verbinde dich erneut, um eine neue Suche zu starten.", "Vos recherches sans compte n’existent plus. Rétablissez la connexion au service pour lancer une nouvelle recherche.", "Le tue ricerche senza account non esistono più. Riconnettiti per iniziare una nuova ricerca.", "Tus búsquedas sin cuenta ya no existen. Vuelve a conectarte para iniciar una nueva búsqueda."],
  "Your searches without an account no longer exist.": ["Deine Suchen ohne Konto gibt es nicht mehr.", "Vos recherches sans compte n’existent plus.", "Le tue ricerche senza account non esistono più.", "Tus búsquedas sin cuenta ya no existen."],
  "Without an account, all your searches are deleted at the latest 24 hours after the first one.": ["Ohne Konto werden alle deine Suchen spätestens 24 Stunden nach der ersten gelöscht.", "Sans compte, toutes vos recherches sont supprimées au plus tard 24 heures après la première.", "Senza un account, tutte le tue ricerche vengono eliminate al più tardi 24 ore dopo la prima.", "Sin una cuenta, todas tus búsquedas se eliminan como máximo 24 horas después de la primera."],
  "Sign in to keep them": ["Melde dich an, um sie zu behalten", "Connectez-vous pour les conserver", "Accedi per conservarle", "Inicia sesión para conservarlas"],
  "Your earlier check was interrupted. Submit this text when you want to try again.": ["Die vorige Prüfung deiner Suche wurde unterbrochen. Sende diesen Text, wenn du es erneut versuchen möchtest.", "La vérification précédente a été interrompue. Envoyez ce texte quand vous souhaitez réessayer.", "La verifica precedente è stata interrotta. Invia questo testo quando vuoi riprovare.", "La comprobación anterior se interrumpió. Envía este texto cuando quieras volver a intentarlo."],
  "Sign in to keep your searches and continue.": ["Melde dich an, um deine Suchen zu behalten und fortzufahren.", "Connectez-vous pour conserver vos recherches et continuer.", "Accedi per conservare le tue ricerche e continuare.", "Inicia sesión para conservar tus búsquedas y continuar."],
  "Sign in to continue": ["Anmelden und fortfahren", "Se connecter pour continuer", "Accedi per continuare", "Inicia sesión para continuar"],
  "Viewed": [
    "Angesehen",
    "Consultée",
    "Visualizzato",
    "Visto"
  ],
  "Retry saving": ["Speichern erneut versuchen", "Réessayer l’enregistrement", "Riprova a salvare", "Volver a guardar"],
  "Review draft conflict": ["Entwurfskonflikt prüfen", "Examiner le conflit de brouillons", "Esamina il conflitto tra bozze", "Revisar el conflicto de borradores"],
  "This workspace changed in another tab. Your unsaved text is still in the search field.": ["Dieser Arbeitsbereich wurde in einem anderen Tab geändert. Dein ungespeicherter Text steht noch im Suchfeld.", "Cet espace a changé dans un autre onglet. Votre texte non enregistré est toujours dans le champ de recherche.", "Questo spazio è cambiato in un’altra scheda. Il testo non salvato è ancora nel campo di ricerca.", "Este espacio cambió en otra pestaña. Tu texto sin guardar sigue en el campo de búsqueda."],
  "A search was deleted in another tab. Its edits cannot be saved to that search. Copy any text you want to keep before using the saved copy.": ["Eine Suche wurde in einem anderen Tab gelöscht. Änderungen daran können nicht mehr gespeichert werden. Kopiere den Text, den du behalten möchtest, bevor du die gespeicherte Fassung verwendest.", "Une recherche a été supprimée dans un autre onglet. Ses modifications ne peuvent plus y être enregistrées. Copiez le texte à conserver avant d’utiliser la version enregistrée.", "Una ricerca è stata eliminata in un’altra scheda. Le modifiche non possono essere salvate in quella ricerca. Copia il testo da conservare prima di usare la versione salvata.", "Se eliminó una búsqueda en otra pestaña. Sus cambios no se pueden guardar en esa búsqueda. Copia el texto que quieras conservar antes de usar la copia guardada."],
  "Deleted search": ["Gelöschte Suche", "Recherche supprimée", "Ricerca eliminata", "Búsqueda eliminada"],
  "Empty draft": ["Leerer Entwurf", "Brouillon vide", "Bozza vuota", "Borrador vacío"],
  "Copy text from {title}": ["Text aus {title} kopieren", "Copier le texte de {title}", "Copia il testo di {title}", "Copiar el texto de {title}"],
  "Copied. You can paste this text into a new search after loading the saved copy.": ["Kopiert. Nach dem Laden der gespeicherten Fassung kannst du den Text in eine neue Suche einfügen.", "Copié. Vous pouvez coller ce texte dans une nouvelle recherche après avoir chargé la version enregistrée.", "Copiato. Puoi incollare questo testo in una nuova ricerca dopo aver caricato la versione salvata.", "Copiado. Puedes pegar este texto en una búsqueda nueva después de cargar la copia guardada."],
  "Copying is unavailable. Select the text above and copy it before loading the saved copy.": ["Kopieren ist nicht verfügbar. Markiere den Text oben und kopiere ihn, bevor du die gespeicherte Fassung lädst.", "La copie est indisponible. Sélectionnez le texte ci-dessus et copiez-le avant de charger la version enregistrée.", "La copia non è disponibile. Seleziona e copia il testo sopra prima di caricare la versione salvata.", "No se puede copiar automáticamente. Selecciona y copia el texto de arriba antes de cargar la copia guardada."],
  "Review the saved copy": ["Gespeicherte Fassung prüfen", "Examiner la version enregistrée", "Esamina la versione salvata", "Revisar la copia guardada"],
  "Keep my edits": ["Meine Änderungen behalten", "Conserver mes modifications", "Mantieni le mie modifiche", "Conservar mis cambios"],
  "Use saved copy and discard these edits": ["Gespeicherte Fassung verwenden und diese Änderungen verwerfen", "Utiliser la version enregistrée et abandonner ces modifications", "Usa la versione salvata e scarta queste modifiche", "Usar la copia guardada y descartar estos cambios"],
  "{count} saved draft": ["{count} gespeicherter Entwurf", "{count} brouillon enregistré", "{count} bozza salvata", "{count} borrador guardado"],
  "{count} saved drafts": ["{count} gespeicherte Entwürfe", "{count} brouillons enregistrés", "{count} bozze salvate", "{count} borradores guardados"],
  "Use this draft": ["Diesen Entwurf verwenden", "Utiliser ce brouillon", "Usa questa bozza", "Usar este borrador"],
  "Discard this saved draft": ["Diesen gespeicherten Entwurf verwerfen", "Supprimer ce brouillon enregistré", "Scarta questa bozza salvata", "Descartar este borrador guardado"],
  "Discard this saved draft?": ["Diesen gespeicherten Entwurf verwerfen?", "Supprimer ce brouillon enregistré ?", "Scartare questa bozza salvata?", "¿Descartar este borrador guardado?"],
  "This removes only the saved draft you selected. Your other searches and drafts stay saved.": ["Nur der ausgewählte gespeicherte Entwurf wird entfernt. Deine anderen Suchen und Entwürfe bleiben gespeichert.", "Seul le brouillon enregistré sélectionné sera supprimé. Vos autres recherches et brouillons restent enregistrés.", "Viene rimossa solo la bozza salvata selezionata. Le altre ricerche e bozze restano salvate.", "Solo se elimina el borrador guardado que seleccionaste. Tus demás búsquedas y borradores se conservan."],
  "Keep draft": ["Entwurf behalten", "Conserver le brouillon", "Mantieni la bozza", "Conservar borrador"],
  "Discard draft": ["Entwurf verwerfen", "Supprimer le brouillon", "Scarta la bozza", "Descartar borrador"],
  "Saved workspace unavailable.": ["Gespeicherter Arbeitsbereich nicht verfügbar.", "Espace enregistré indisponible.", "Spazio salvato non disponibile.", "Espacio guardado no disponible."],
  "Viewed status is not synced yet.": ["Der Gesehen-Status ist noch nicht synchronisiert.", "L’état de consultation n’est pas encore synchronisé.", "Lo stato di visualizzazione non è ancora sincronizzato.", "Las ofertas vistas aún no están sincronizadas."],
  "This position is no longer available to sync.": ["Diese Stelle kann nicht mehr synchronisiert werden.", "Cette offre ne peut plus être synchronisée.", "Questa posizione non può più essere sincronizzata.", "Esta oferta ya no se puede sincronizar."],
  "Reconnect the saved workspace before continuing.": ["Verbinde den gespeicherten Arbeitsbereich erneut, bevor du fortfährst.", "Reconnectez l’espace enregistré avant de continuer.", "Riconnetti lo spazio salvato prima di continuare.", "Vuelve a conectar el espacio guardado antes de continuar."],
  "Review the draft conflict before continuing. Your unsaved text is still here.": ["Prüfe den Entwurfskonflikt, bevor du fortfährst. Dein ungespeicherter Text ist noch hier.", "Examinez le conflit de brouillons avant de continuer. Votre texte non enregistré est toujours ici.", "Esamina il conflitto tra bozze prima di continuare. Il testo non salvato è ancora qui.", "Revisa el conflicto de borradores antes de continuar. Tu texto sin guardar sigue aquí."],
  "Your account already has an unsent draft. The text you just typed is still in the search field.": ["In deinem Konto liegt schon ein nicht abgeschickter Entwurf. Der Text, den du gerade eingegeben hast, steht noch im Suchfeld.", "Votre compte contient déjà un brouillon non envoyé. Le texte que vous venez de saisir est toujours dans le champ de recherche.", "Nel tuo account c’è già una bozza non inviata. Il testo che hai appena scritto è ancora nel campo di ricerca.", "Tu cuenta ya tiene un borrador sin enviar. El texto que acabas de escribir sigue en el campo de búsqueda."],
  "This workspace changed in another tab. Review both copies before saving.": ["Dieser Arbeitsbereich wurde in einem anderen Tab geändert. Prüfe beide Fassungen vor dem Speichern.", "Cet espace a changé dans un autre onglet. Examinez les deux versions avant d’enregistrer.", "Questo spazio è cambiato in un’altra scheda. Esamina entrambe le versioni prima di salvare.", "Este espacio cambió en otra pestaña. Revisa ambas copias antes de guardar."],
  "Your latest edits are still being saved. Please try again.": ["Deine neuesten Änderungen werden noch gespeichert. Bitte versuche es erneut.", "Vos dernières modifications sont encore en cours d’enregistrement. Réessayez.", "Le ultime modifiche sono ancora in fase di salvataggio. Riprova.", "Tus últimos cambios aún se están guardando. Inténtalo de nuevo."],
  "Checking the existing search…": ["Bestehende Suche wird geprüft…", "Vérification de la recherche existante…", "Verifica della ricerca esistente…", "Comprobando la búsqueda existente…"],
  "Reconnect before changing saved searches.": ["Verbinde dich erneut, bevor du gespeicherte Suchen änderst.", "Rétablissez la connexion au service avant de modifier les recherches enregistrées.", "Riconnettiti prima di modificare le ricerche salvate.", "Vuelve a conectarte antes de modificar las búsquedas guardadas."],
  "Company updates": ["Unternehmensmeldungen", "Actualités des entreprises", "Aggiornamenti sulle aziende", "Noticias de empresas"],
  "Newly observed listings, {period}: {current}; week before: {previous}": ["Neu erfasste Stellenanzeigen, {period}: {current}; Vorwoche: {previous}", "Nouvelles offres repérées, {period} : {current} ; semaine précédente : {previous}", "Nuovi annunci rilevati, {period}: {current}; settimana precedente: {previous}", "Nuevas ofertas detectadas, {period}: {current}; semana anterior: {previous}"],
  "Newly observed listings changed {change}, {period}: {current}; week before: {previous}": ["Änderung neu erfasster Stellenanzeigen: {change}, {period}: {current}; Vorwoche: {previous}", "Évolution des nouvelles offres repérées : {change}, {period} : {current} ; semaine précédente : {previous}", "Variazione dei nuovi annunci rilevati: {change}, {period}: {current}; settimana precedente: {previous}", "Cambio en las nuevas ofertas detectadas: {change}, {period}: {current}; semana anterior: {previous}"],
  "This is unavailable right now. Try again later.": [
    "Das ist gerade nicht verfügbar. Versuche es später erneut.",
    "Cette fonction est momentanément indisponible. Réessayez plus tard.",
    "Questa funzione non è disponibile al momento. Riprova più tardi.",
    "Esta función no está disponible ahora. Vuelve a intentarlo más tarde."
  ],
  "Choose a supported interface language.": [
    "Wähle eine unterstützte Sprache für die Oberfläche.",
    "Choisissez une langue d’interface prise en charge.",
    "Scegli una lingua dell’interfaccia supportata.",
    "Elige un idioma de interfaz compatible."
  ],

  "Our privacy notice and terms are in {language}.": [
    "Unsere Datenschutzhinweise und Nutzungsbedingungen sind auf {language}.",
    "Notre notice de confidentialité et nos conditions d’utilisation sont en {language}.",
    "La nostra informativa sulla privacy e le condizioni d’uso sono in {language}.",
    "Nuestro aviso de privacidad y las condiciones de uso están en {language}."
  ],
"Your language preference changed elsewhere. Review your saved choice and try again.": ["Deine Spracheinstellung wurde anderswo geändert. Prüfe deine gespeicherte Auswahl und versuche es erneut.", "Votre préférence de langue a changé ailleurs. Vérifiez votre choix enregistré et réessayez.", "La preferenza di lingua è cambiata altrove. Controlla la scelta salvata e riprova.", "Tu preferencia de idioma cambió en otro lugar. Revisa tu elección guardada e inténtalo de nuevo."],
  "More companies ↗": [
    "Weitere Unternehmen ↗",
    "Plus d’entreprises ↗",
    "Altre aziende ↗",
    "Más empresas ↗"
  ],
  "Reload directory": [
    "Katalog neu laden",
    "Recharger le catalogue",
    "Ricarica il catalogo",
    "Recargar el catálogo"
  ],
  "The company directory changed. Reload the directory to continue.": [
    "Der Unternehmenskatalog hat sich geändert. Lade ihn neu, um fortzufahren.",
    "Le catalogue des entreprises a changé. Rechargez-le pour continuer.",
    "Il catalogo delle aziende è cambiato. Ricaricalo per continuare.",
    "El catálogo de empresas ha cambiado. Recárgalo para continuar."
  ],
  "The company directory could not be verified. Please try again shortly.": [
    "Der Unternehmenskatalog konnte nicht überprüft werden. Versuche es in Kürze erneut.",
    "Le catalogue des entreprises n’a pas pu être vérifié. Réessayez dans un instant.",
    "Non è stato possibile verificare il catalogo delle aziende. Riprova tra poco.",
    "No se pudo verificar el catálogo de empresas. Inténtalo de nuevo en unos instantes."
  ],

  "Fresh jobs. Clear sources.": [
    "Frische Jobs. Klare Quellen.",
    "Offres récentes. Sources claires.",
    "Offerte recenti. Fonti chiare.",
    "Ofertas recientes. Fuentes claras."
  ],
  "Page not found": [
    "Seite nicht gefunden",
    "Page introuvable",
    "Pagina non trovata",
    "Página no encontrada"
  ],
  "Coverage temporarily unavailable": [
    "Abdeckung vorübergehend nicht verfügbar",
    "Couverture temporairement indisponible",
    "Copertura temporaneamente non disponibile",
    "Cobertura no disponible temporalmente"
  ],
  "Find fresh jobs first observed in the last 14 days. Original employer sources, no paid placement, and transparent company coverage.": [
    "Finde aktuelle Stellen, die wir in den letzten 14 Tagen erstmals gesehen haben. Originalquellen der Arbeitgeber, keine bezahlte Platzierung und transparente Abdeckung der Unternehmen.",
    "Trouvez des offres repérées pour la première fois dans les 14 derniers jours. Sources directes des employeurs, aucun placement payant et couverture transparente des entreprises.",
    "Trova offerte rilevate per la prima volta negli ultimi 14 giorni. Fonti originali dei datori di lavoro, nessun posizionamento a pagamento e copertura trasparente delle aziende.",
    "Encuentra ofertas vistas por primera vez en los últimos 14 días. Fuentes originales de las empresas, sin posiciones de pago y con cobertura transparente."
  ],
  "Browse the companies included in Justup and open their hiring reports: roles, remote work and hiring countries in recent listings. Request a missing company.": [
    "Durchsuche die Unternehmen auf Justup und öffne ihre Stellenberichte: Rollen, Remote-Arbeit und Länder in aktuellen Anzeigen. Frage ein fehlendes Unternehmen an.",
    "Parcourez les entreprises présentes sur Justup et ouvrez leurs rapports de recrutement : postes, télétravail et pays dans les offres récentes. Demandez une entreprise manquante.",
    "Esplora le aziende presenti su Justup e apri i loro rapporti sulle offerte: ruoli, lavoro da remoto e paesi negli annunci recenti. Richiedi un’azienda mancante.",
    "Explora las empresas incluidas en Justup y abre sus informes de empleo: puestos, trabajo remoto y países en las ofertas recientes. Solicita una empresa que falte."
  ],

  "{count} position still awaiting requirement checks.": [
    "{count} Stelle wartet noch auf die Anforderungsprüfung.",
    "{count} poste attend encore la vérification des critères.",
    "{count} posizione attende ancora la verifica dei requisiti.",
    "En {count} oferta falta comprobar los requisitos."
  ],
  "{count} check failed. This position is not included.": [
    "{count} Prüfung fehlgeschlagen. Diese Stelle ist nicht enthalten.",
    "{count} vérification a échoué. Ce poste n’est pas inclus.",
    "{count} verifica non riuscita. Questa posizione non è inclusa.",
    "{count} comprobación fallida. Esta oferta no se incluye."
  ],
  "{count} position lacks enough evidence to confirm a match.": [
    "Bei {count} Stelle fehlen Belege, um eine Übereinstimmung zu bestätigen.",
    "Pour {count} poste, les preuves ne suffisent pas à confirmer la correspondance.",
    "Per {count} posizione mancano elementi sufficienti per confermare la corrispondenza.",
    "En {count} oferta falta información para confirmar la coincidencia."
  ],

  "Invalid request.": [
    "Ungültige Anfrage.",
    "Demande non valide.",
    "Richiesta non valida.",
    "Solicitud no válida."
  ],
  "Sign in to continue.": [
    "Melde dich an, um fortzufahren.",
    "Connectez-vous pour continuer.",
    "Accedi per continuare.",
    "Inicia sesión para continuar."
  ],
  "Sign-in is unavailable right now. Try again later.": [
    "Die Anmeldung ist gerade nicht möglich. Versuche es später erneut.",
    "La connexion est momentanément indisponible. Réessayez plus tard.",
    "L’accesso non è disponibile al momento. Riprova più tardi.",
    "No se puede iniciar sesión ahora. Vuelve a intentarlo más tarde."
  ],
  "This request is not allowed.": [
    "Diese Anfrage ist nicht erlaubt.",
    "Cette demande n’est pas autorisée.",
    "Questa richiesta non è consentita.",
    "Esta solicitud no está permitida."
  ],
  "Deletion is temporarily unavailable.": ["Löschen ist vorübergehend nicht möglich.", "La suppression est momentanément indisponible.", "L’eliminazione non è al momento disponibile.", "No se puede eliminar en este momento."],
  "Send a bounded JSON object.": [
    "Sende ein JSON-Objekt innerhalb der Größenbegrenzung.",
    "Envoyez un objet JSON respectant la limite de taille.",
    "Invia un oggetto JSON entro il limite di dimensione.",
    "Envía un objeto JSON dentro del límite de tamaño."
  ],
  "Not found.": [
    "Nicht gefunden.",
    "Introuvable.",
    "Non trovato.",
    "No encontrado."
  ],
  "Invalid company catalogue link.": ["Ungültiger Link zum Unternehmenskatalog.", "Lien vers le catalogue des entreprises non valide.", "Link al catalogo delle aziende non valido.", "Enlace al catálogo de empresas no válido."],
  "Too many requests.": [
    "Zu viele Anfragen.",
    "Trop de demandes.",
    "Troppe richieste.",
    "Demasiadas solicitudes."
  ],
  "Too many requests. Try again later.": [
    "Zu viele Anfragen. Versuche es später erneut.",
    "Trop de demandes. Réessayez plus tard.",
    "Troppe richieste. Riprova più tardi.",
    "Demasiadas solicitudes. Inténtalo más tarde."
  ],
  "Many company requests are waiting.": [
    "Viele Firmenanfragen warten gerade.",
    "De nombreuses demandes d’entreprise sont en attente.",
    "Molte richieste di aziende sono in attesa.",
    "Hay muchas solicitudes de empresas en espera."
  ],
  "Many company requests are waiting. Try again in a minute.": [
    "Viele Firmenanfragen warten gerade. Versuche es in einer Minute erneut.",
    "De nombreuses demandes d’entreprise sont en attente. Réessayez dans une minute.",
    "Molte richieste di aziende sono in attesa. Riprova tra un minuto.",
    "Hay muchas solicitudes de empresas en espera. Inténtalo de nuevo en un minuto."
  ],
  "Many billing requests are waiting.": [
    "Viele Zahlungsanfragen warten gerade.",
    "De nombreuses demandes de facturation sont en attente.",
    "Molte richieste di fatturazione sono in attesa.",
    "Hay muchas solicitudes de facturación en espera."
  ],
  "Many billing requests are waiting. Try again in a minute.": [
    "Viele Zahlungsanfragen warten gerade. Versuche es in einer Minute erneut.",
    "De nombreuses demandes de facturation sont en attente. Réessayez dans une minute.",
    "Molte richieste di fatturazione sono in attesa. Riprova tra un minuto.",
    "Hay muchas solicitudes de facturación en espera. Inténtalo de nuevo en un minuto."
  ],
  "Many searches are waiting.": [
    "Viele Suchen warten gerade.",
    "De nombreuses recherches sont en attente.",
    "Molte ricerche sono in attesa.",
    "Hay muchas búsquedas en espera."
  ],
  "Many searches are waiting. Try again in a minute.": [
    "Viele Suchen warten gerade. Versuche es in einer Minute erneut.",
    "De nombreuses recherches sont en attente. Réessayez dans une minute.",
    "Molte ricerche sono in attesa. Riprova tra un minuto.",
    "Hay muchas búsquedas en espera. Inténtalo de nuevo en un minuto."
  ],
  "The task limit has been reached.": [
    "Das Limit für Aufgaben ist erreicht.",
    "La limite de tâches a été atteinte.",
    "Il limite di attività è stato raggiunto.",
    "Se ha alcanzado el límite de tareas."
  ],
  "Search is paused: Justup has reached its limit for reading new searches. Your saved searches and their results still work.": [
    "Die Suche ist pausiert: Justup hat sein Limit für die Auswertung neuer Suchen erreicht. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "La recherche est en pause : Justup a atteint sa limite d’interprétation de nouvelles recherches. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "La ricerca è in pausa: Justup ha raggiunto il limite per la lettura di nuove ricerche. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "La búsqueda está en pausa: Justup ha alcanzado su límite para leer nuevas búsquedas. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "Today’s free searches are used up. They are back at {time}. Your saved searches and their results still work.": [
    "Die kostenlosen Suchen für heute sind aufgebraucht. Ab {time} Uhr gibt es wieder welche. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "Les recherches gratuites du jour sont épuisées. Elles seront de nouveau disponibles à {time}. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "Le ricerche gratuite per oggi sono esaurite. Tornano disponibili alle ore {time}. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "Las búsquedas gratuitas de hoy se han agotado. Disponibles de nuevo: {time}. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "Free searches have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work.": [
    "Die kostenlosen Suchen haben ihr Limit für die letzten 32 Tage erreicht. Versuche es später erneut. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "Les recherches gratuites ont atteint leur limite pour les 32 derniers jours. Réessayez plus tard. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "Le ricerche gratuite hanno raggiunto il limite per gli ultimi 32 giorni. Riprova più tardi. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "Las búsquedas gratuitas han alcanzado el límite de los últimos 32 días. Vuelve a intentarlo más tarde. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "Today’s limit for new searches without an account has been reached. New searches are back at {time}. Your saved searches and their results still work.": [
    "Das heutige Limit für neue Suchen ohne Konto ist erreicht. Ab {time} Uhr gibt es wieder welche. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "La limite du jour pour les nouvelles recherches sans compte est atteinte. Elles seront de nouveau possibles à {time}. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "Il limite di oggi per le nuove ricerche senza account è stato raggiunto. Tornano disponibili alle ore {time}. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "Se ha alcanzado el límite de hoy para búsquedas nuevas sin cuenta. Disponibles de nuevo: {time}. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "New searches without an account have reached their limit for the last 32 days. Try again later. Your saved searches and their results still work.": [
    "Das Limit der letzten 32 Tage für neue Suchen ohne Konto ist erreicht. Versuche es später erneut. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "La limite des 32 derniers jours pour les nouvelles recherches sans compte est atteinte. Réessayez plus tard. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "Le nuove ricerche senza account hanno raggiunto il limite degli ultimi 32 giorni. Riprova più tardi. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "Las búsquedas nuevas sin cuenta han alcanzado el límite de los últimos 32 días. Vuelve a intentarlo más tarde. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "You have reached today’s limit for new searches. New searches are back at {time}. Your saved searches and their results still work.": [
    "Du hast das heutige Limit für neue Suchen erreicht. Ab {time} Uhr gibt es wieder welche. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "Vous avez atteint la limite de nouvelles recherches pour aujourd’hui. Elles seront de nouveau disponibles à {time}. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "Hai raggiunto il limite di nuove ricerche per oggi. Tornano disponibili alle ore {time}. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "Has alcanzado el límite de nuevas búsquedas de hoy. Disponibles de nuevo: {time}. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "Search is paused: Justup has reached today’s limit for reading new searches. New searches are back at {time}. Your saved searches and their results still work.": [
    "Die Suche ist pausiert: Justup hat sein heutiges Limit für das Lesen neuer Suchen erreicht. Ab {time} Uhr geht es weiter. Deine gespeicherten Suchen und ihre Ergebnisse funktionieren weiterhin.",
    "La recherche est en pause : Justup a atteint sa limite du jour pour la lecture de nouvelles recherches. Elle reprend à {time}. Vos recherches enregistrées et leurs résultats restent disponibles.",
    "La ricerca è in pausa: Justup ha raggiunto il limite di oggi per la lettura di nuove ricerche. Riprende alle ore {time}. Le tue ricerche salvate e i relativi risultati continuano a funzionare.",
    "La búsqueda está en pausa: Justup ha alcanzado el límite de hoy para leer nuevas búsquedas. Disponible de nuevo: {time}. Tus búsquedas guardadas y sus resultados siguen funcionando."
  ],
  "This request reached a daily limit that has since been renewed. Try again.": [
    "Diese Anfrage ist an einem Tageslimit gescheitert, das inzwischen erneuert wurde. Versuche es noch einmal.",
    "Cette demande s’est arrêtée à une limite quotidienne, renouvelée depuis. Réessayez.",
    "Questa richiesta si è fermata a un limite giornaliero, nel frattempo rinnovato. Riprova.",
    "Esta solicitud se detuvo por un límite diario que ya se ha renovado. Vuelve a intentarlo."
  ],
  "This request key was already used.": [
    "Dieser Anfrageschlüssel wurde bereits verwendet.",
    "Cette clé de demande a déjà été utilisée.",
    "Questa chiave di richiesta è già stata utilizzata.",
    "Esta clave de solicitud ya se ha utilizado."
  ],
  "This list changed. Reload it and try again.": [
    "Diese Liste hat sich geändert. Lade sie neu und versuche es erneut.",
    "Cette liste a changé. Rechargez-la et réessayez.",
    "Questo elenco è cambiato. Ricaricalo e riprova.",
    "Esta lista ha cambiado. Recárgala e inténtalo de nuevo."
  ],
  "Invalid cursor.": [
    "Ungültiger Ergebniscursor.",
    "Curseur de résultats non valide.",
    "Cursore dei risultati non valido.",
    "Cursor de resultados no válido."
  ],
  "Invalid page size.": [
    "Ungültige Ergebnisanzahl.",
    "Taille de page non valide.",
    "Dimensione della pagina non valida.",
    "Tamaño de página no válido."
  ],
  "Invalid query.": [
    "Ungültige Suchanfrage.",
    "Recherche non valide.",
    "Ricerca non valida.",
    "Búsqueda no válida."
  ],
  "This feature is temporarily unavailable.": [
    "Diese Funktion ist vorübergehend nicht verfügbar.",
    "Cette fonctionnalité est temporairement indisponible.",
    "Questa funzione è temporaneamente non disponibile.",
    "Esta función no está disponible temporalmente."
  ],
  "This search changed. Reload it and try again.": [
    "Diese Suche hat sich geändert. Lade sie neu und versuche es erneut.",
    "Cette recherche a changé. Rechargez-la et réessayez.",
    "Questa ricerca è cambiata. Ricaricala e riprova.",
    "Esta búsqueda ha cambiado. Recárgala e inténtalo de nuevo."
  ],
  "This company match changed. Reload it and try again.": [
    "Dieser Unternehmensvorschlag hat sich geändert. Lade ihn neu und versuche es erneut.",
    "Cette correspondance a changé. Rechargez-la et réessayez.",
    "Questa corrispondenza è cambiata. Ricaricala e riprova.",
    "Esta coincidencia ha cambiado. Recárgala y vuelve a intentarlo."
  ],
  "The request could not be completed.": [
    "Die Anfrage konnte nicht abgeschlossen werden.",
    "La demande n’a pas pu aboutir.",
    "Impossibile completare la richiesta.",
    "No se pudo completar la solicitud."
  ],
  "This task could not finish.": [
    "Diese Aufgabe konnte nicht abgeschlossen werden.",
    "Cette tâche n’a pas pu se terminer.",
    "Impossibile completare questa attività.",
    "No se pudo completar esta tarea."
  ],
  "Paid access remains active until the paid period ends.": [
    "Der bezahlte Zugang bleibt bis zum Ende des bezahlten Zeitraums aktiv.",
    "L’accès payant reste actif jusqu’à la fin de la période payée.",
    "L’accesso a pagamento resta attivo fino alla fine del periodo pagato.",
    "El acceso de pago sigue activo hasta el final del periodo pagado."
  ],
  "Payment needs attention; access remains active until the paid period ends.": [
    "Bei der Zahlung gibt es ein Problem; der Zugang bleibt bis zum Ende des bezahlten Zeitraums aktiv.",
    "Le paiement nécessite votre attention ; l’accès reste actif jusqu’à la fin de la période payée.",
    "Il pagamento richiede attenzione; l’accesso resta attivo fino alla fine del periodo pagato.",
    "El pago requiere atención; el acceso sigue activo hasta el final del periodo pagado."
  ],
  "Paid access is active.": [
    "Der bezahlte Zugang ist aktiv.",
    "L’accès payant est actif.",
    "L’accesso a pagamento è attivo.",
    "El acceso de pago está activo."
  ],
  "Free access is active.": [
    "Der kostenlose Zugang ist aktiv.",
    "L’accès gratuit est actif.",
    "L’accesso gratuito è attivo.",
    "El acceso gratuito está activo."
  ],
  "Payment status is being checked.": [
    "Der Zahlungsstatus wird geprüft.",
    "Le statut du paiement est en cours de vérification.",
    "Lo stato del pagamento è in verifica.",
    "Se está comprobando el estado del pago."
  ],
  "Your free period has ended.": [
    "Dein kostenloser Zeitraum ist abgelaufen.",
    "Votre période gratuite est terminée.",
    "Il tuo periodo gratuito è terminato.",
    "Tu periodo gratuito ha terminado."
  ],
  "Paid access has ended.": [
    "Der bezahlte Zugang ist abgelaufen.",
    "L’accès payant est terminé.",
    "L’accesso a pagamento è terminato.",
    "El acceso de pago ha terminado."
  ],
  "Payments are temporarily unavailable. Please try again later.": [
    "Zahlungen sind vorübergehend nicht möglich. Bitte versuche es später erneut.",
    "Les paiements sont momentanément indisponibles. Veuillez réessayer plus tard.",
    "I pagamenti sono temporaneamente non disponibili. Riprova più tardi.",
    "Los pagos no están disponibles temporalmente. Inténtalo de nuevo más tarde."
  ],
  "Your last request is still being processed. Please try again in a moment.": [
    "Deine letzte Anfrage wird noch bearbeitet. Bitte versuche es gleich noch einmal.",
    "Votre dernière demande est encore en cours de traitement. Veuillez réessayer dans un instant.",
    "La tua ultima richiesta è ancora in elaborazione. Riprova tra un momento.",
    "Tu última solicitud aún se está procesando. Inténtalo de nuevo en un momento."
  ],
  "Your plan has changed. Reload the page and try again.": [
    "Dein Abo hat sich geändert. Lade die Seite neu und versuche es noch einmal.",
    "Votre abonnement a changé. Rechargez la page et réessayez.",
    "Il tuo abbonamento è cambiato. Ricarica la pagina e riprova.",
    "Tu plan ha cambiado. Recarga la página e inténtalo de nuevo."
  ],
  "Your account is being deleted.": [
    "Dein Konto wird gelöscht.",
    "Votre compte est en cours de suppression.",
    "Il tuo account è in fase di eliminazione.",
    "Tu cuenta se está eliminando."
  ],
  "Your account is being deleted. This finishes by itself as soon as it is certain that you will not be charged again.": [
    "Dein Konto wird gelöscht. Das wird von selbst abgeschlossen, sobald feststeht, dass dir nichts mehr berechnet wird.",
    "Votre compte est en cours de suppression. La suppression se termine d’elle-même dès qu’il est certain que vous ne serez plus débité.",
    "Il tuo account è in fase di eliminazione. L’operazione si conclude da sola non appena è certo che non ti verrà addebitato altro.",
    "Tu cuenta se está eliminando. El proceso termina solo en cuanto sea seguro que no se te volverá a cobrar."
  ],
  "Your last payment failed. Update your payment method to get full access back.": [
    "Deine letzte Zahlung ist fehlgeschlagen. Aktualisiere deine Zahlungsmethode, um wieder vollen Zugang zu haben.",
    "Votre dernier paiement a échoué. Mettez à jour votre moyen de paiement pour retrouver l’accès complet.",
    "Il tuo ultimo pagamento non è riuscito. Aggiorna il metodo di pagamento per riavere l’accesso completo.",
    "Tu último pago ha fallado. Actualiza tu método de pago para recuperar el acceso completo."
  ],
  "Your last payment failed. Update your payment method to keep full access after your free period.": [
    "Deine letzte Zahlung ist fehlgeschlagen. Aktualisiere deine Zahlungsmethode, um auch nach deinem kostenlosen Zeitraum vollen Zugang zu haben.",
    "Votre dernier paiement a échoué. Mettez à jour votre moyen de paiement pour garder l’accès complet après votre période gratuite.",
    "Il tuo ultimo pagamento non è riuscito. Aggiorna il metodo di pagamento per mantenere l’accesso completo dopo il periodo gratuito.",
    "Tu último pago ha fallado. Actualiza tu método de pago para mantener el acceso completo después de tu periodo gratuito."
  ],
  "Your subscription could not be stopped yet. Your account has not been deleted.": [
    "Dein Abo konnte noch nicht beendet werden. Dein Konto wurde nicht gelöscht.",
    "Votre abonnement n’a pas encore pu être résilié. Votre compte n’a pas été supprimé.",
    "Non è stato ancora possibile annullare il tuo abbonamento. Il tuo account non è stato eliminato.",
    "Aún no se ha podido cancelar tu suscripción. Tu cuenta no se ha eliminado."
  ],
  "We need to check your subscription first. Your account has not been deleted.": [
    "Wir müssen zuerst dein Abo prüfen. Dein Konto wurde nicht gelöscht.",
    "Nous devons d’abord vérifier votre abonnement. Votre compte n’a pas été supprimé.",
    "Dobbiamo prima verificare il tuo abbonamento. Il tuo account non è stato eliminato.",
    "Primero tenemos que comprobar tu suscripción. Tu cuenta no se ha eliminado."
  ],
  "Your payment could not be confirmed yet. Please try again later.": [
    "Deine Zahlung konnte noch nicht bestätigt werden. Bitte versuche es später erneut.",
    "Votre paiement n’a pas encore pu être confirmé. Veuillez réessayer plus tard.",
    "Non è stato ancora possibile confermare il tuo pagamento. Riprova più tardi.",
    "Aún no se ha podido confirmar tu pago. Inténtalo de nuevo más tarde."
  ],

"Interface preferences are unavailable.": ["Spracheinstellungen sind nicht verfügbar.", "Les préférences de langue sont indisponibles.", "Le preferenze di lingua non sono disponibili.", "Las preferencias de idioma no están disponibles."],
  "Checking every requirement…": [
    "Jede Anforderung wird geprüft…",
    "Vérification de chaque critère…",
    "Verifica di ogni requisito…",
    "Comprobando cada requisito…"
  ],
  "Search saved.": [
    "Suche gespeichert.",
    "Recherche enregistrée.",
    "Ricerca salvata.",
    "Búsqueda guardada."
  ],
  "Search saved with your confirmed limitations.": [
    "Suche mit deinen bestätigten Einschränkungen gespeichert.",
    "Recherche enregistrée avec les limites que vous avez confirmées.",
    "Ricerca salvata con i limiti confermati.",
    "Búsqueda guardada con las limitaciones que has confirmado."
  ],
  "Your newer edits have not been applied.": [
    "Deine neueren Änderungen wurden nicht angewendet.",
    "Vos modifications les plus récentes n’ont pas été appliquées.",
    "Le modifiche più recenti non sono state applicate.",
    "No se han aplicado tus cambios más recientes."
  ],
  "The last accepted revision and its results are unchanged.": [
    "Die zuletzt bestätigte Version und ihre Ergebnisse sind unverändert.",
    "La dernière version validée et ses résultats restent inchangés.",
    "L’ultima versione confermata e i suoi risultati restano invariati.",
    "La última versión aceptada y sus resultados no han cambiado."
  ],
  "The last accepted search is unchanged.": [
    "Die zuletzt bestätigte Suche ist unverändert.",
    "La dernière recherche validée reste inchangée.",
    "L’ultima ricerca confermata resta invariata.",
    "La última búsqueda aceptada no ha cambiado."
  ],
  "The earlier search needs clarification. Submit your updated text to continue.": [
    "Die vorherige Suche benötigt eine Klarstellung. Sende deinen aktualisierten Text, um fortzufahren.",
    "La recherche précédente doit être précisée. Envoyez votre texte actualisé pour continuer.",
    "La ricerca precedente richiede un chiarimento. Invia il testo aggiornato per continuare.",
    "La búsqueda anterior necesita aclaración. Envía el texto actualizado para continuar."
  ],
  "The service returned a different search. Please reconnect.": [
    "Der Dienst hat eine andere Suche zurückgegeben. Verbinde dich erneut.",
    "Le service a renvoyé une autre recherche. Rétablissez la connexion.",
    "Il servizio ha restituito una ricerca diversa. Riconnettiti.",
    "El servicio ha devuelto otra búsqueda. Vuelve a conectarte."
  ],
  "The service returned an outdated proposal. Please retry.": [
    "Der Dienst hat einen veralteten Vorschlag zurückgegeben. Versuche es erneut.",
    "Le service a renvoyé une proposition obsolète. Réessayez.",
    "Il servizio ha restituito una proposta obsoleta. Riprova.",
    "El servicio ha devuelto una propuesta antigua. Inténtalo de nuevo."
  ],
  "The service returned an unexpected search revision. Please reconnect.": [
    "Der Dienst hat eine unerwartete Suchversion zurückgegeben. Verbinde dich erneut.",
    "Le service a renvoyé une version inattendue de la recherche. Rétablissez la connexion.",
    "Il servizio ha restituito una versione inattesa della ricerca. Riconnettiti.",
    "El servicio ha devuelto una versión inesperada de la búsqueda. Vuelve a conectarte."
  ],
  "The search task returned an unrelated result.": [
    "Die Suchaufgabe hat ein unpassendes Ergebnis zurückgegeben.",
    "La recherche a renvoyé un résultat sans rapport.",
    "La ricerca ha restituito un risultato non pertinente.",
    "La búsqueda ha devuelto un resultado no relacionado."
  ],
  "The service returned an unexpected confirmed revision.": [
    "Der Dienst hat eine unerwartete bestätigte Version zurückgegeben.",
    "Le service a renvoyé une version validée inattendue.",
    "Il servizio ha restituito una versione confermata inattesa.",
    "El servicio ha devuelto una versión confirmada inesperada."
  ],
  "The company check returned an unexpected result. Please try another lead.": [
    "Die Prüfung des Unternehmens ergab ein unerwartetes Ergebnis. Versuche einen anderen Hinweis.",
    "La vérification de l’entreprise a renvoyé un résultat inattendu. Essayez une autre piste.",
    "La verifica dell’azienda ha restituito un risultato inatteso. Prova un’altra segnalazione.",
    "La comprobación de la empresa ha devuelto un resultado inesperado. Prueba otra pista."
  ],
  "This request is no longer available.": [
    "Diese Anfrage ist nicht mehr verfügbar.",
    "Cette demande n’est plus disponible.",
    "Questa richiesta non è più disponibile.",
    "Esta solicitud ya no está disponible."
  ],
  "Please reconnect before trying again.": [
    "Bitte verbinde dich erneut, bevor du es noch einmal versuchst.",
    "Rétablissez la connexion avant de réessayer.",
    "Riconnettiti prima di riprovare.",
    "Vuelve a conectarte antes de intentarlo de nuevo."
  ],
  "The request timed out. Please try again.": [
    "Die Anfrage hat zu lange gedauert. Versuche es erneut.",
    "La requête a expiré. Réessayez.",
    "La richiesta è scaduta. Riprova.",
    "La solicitud ha agotado el tiempo de espera. Inténtalo de nuevo."
  ],
  "The service is unavailable. Your accepted search has been kept.": [
    "Der Dienst ist nicht verfügbar. Deine bestätigte Suche bleibt erhalten.",
    "Le service est indisponible. Votre recherche validée a été conservée.",
    "Il servizio non è disponibile. La ricerca confermata è stata conservata.",
    "El servicio no está disponible. Se ha conservado tu búsqueda aceptada."
  ],
  "The service is unavailable. Please try again.": [
    "Der Dienst ist nicht verfügbar. Versuche es erneut.",
    "Le service est indisponible. Réessayez.",
    "Il servizio non è disponibile. Riprova.",
    "El servicio no está disponible. Inténtalo de nuevo."
  ],
  "The service returned an unreadable response. Please retry.": [
    "Der Dienst hat eine unlesbare Antwort zurückgegeben. Versuche es erneut.",
    "Le service a renvoyé une réponse illisible. Réessayez.",
    "Il servizio ha restituito una risposta illeggibile. Riprova.",
    "El servicio ha devuelto una respuesta ilegible. Inténtalo de nuevo."
  ],
  "The service could not complete this request.": [
    "Der Dienst konnte diese Anfrage nicht abschließen.",
    "Le service n’a pas pu terminer cette demande.",
    "Il servizio non è riuscito a completare la richiesta.",
    "El servicio no pudo completar esta solicitud."
  ],
  "The service returned a different task. Please retry.": [
    "Der Dienst hat eine andere Aufgabe zurückgegeben. Versuche es erneut.",
    "Le service a renvoyé une autre tâche. Réessayez.",
    "Il servizio ha restituito un’attività diversa. Riprova.",
    "El servicio ha devuelto otra tarea. Inténtalo de nuevo."
  ],
  "The background check failed. Please try again.": [
    "Die Prüfung ist fehlgeschlagen. Versuche es erneut.",
    "La vérification a échoué. Réessayez.",
    "La verifica non è riuscita. Riprova.",
    "La comprobación ha fallado. Inténtalo de nuevo."
  ],
  "This check is taking longer than usual. Check again to see whether it has finished.": [
    "Diese Prüfung dauert länger als üblich. Prüfe erneut, ob sie fertig ist.",
    "Cette vérification prend plus de temps que d’habitude. Vérifiez à nouveau si elle est terminée.",
    "Questa verifica richiede più tempo del solito. Controlla di nuovo se è terminata.",
    "Esta comprobación está tardando más de lo habitual. Comprueba de nuevo si ha terminado."
  ],
  "This check is taking longer than usual. Press Search to see whether it has finished.": [
    "Diese Prüfung dauert länger als üblich. Drücke „Suchen“, um zu sehen, ob sie fertig ist.",
    "Cette vérification prend plus de temps que d’habitude. Appuyez sur « Rechercher » pour voir si elle est terminée.",
    "Questa verifica richiede più tempo del solito. Premi «Cerca» per vedere se è terminata.",
    "Esta comprobación está tardando más de lo habitual. Pulsa «Buscar» para ver si ha terminado."
  ],
  "Try again after {count} second.": [
    "Versuche es in {count} Sekunde erneut.",
    "Réessayez dans {count} seconde.",
    "Riprova tra {count} secondo.",
    "Inténtalo de nuevo dentro de {count} segundo."
  ],
  "Try again after {count} seconds.": [
    "Versuche es in {count} Sekunden erneut.",
    "Réessayez dans {count} secondes.",
    "Riprova tra {count} secondi.",
    "Inténtalo de nuevo dentro de {count} segundos."
  ],
  "Try again after {minutes} minutes.": [
    "Versuche es nach {minutes} Minuten erneut.",
    "Réessayez dans {minutes} minutes.",
    "Riprova tra {minutes} minuti.",
    "Inténtalo de nuevo dentro de {minutes} minutos."
  ],
  "Try again after {hours} hours.": [
    "Versuche es in {hours} Stunden erneut.",
    "Réessayez dans {hours} heures.",
    "Riprova tra {hours} ore.",
    "Inténtalo de nuevo dentro de {hours} horas."
  ],
  "Reference: {reference}.": [
    "Referenz: {reference}.",
    "Référence : {reference}.",
    "Riferimento: {reference}.",
    "Referencia: {reference}."
  ],

"Company catalogue": ["Unternehmenskatalog", "Catalogue des entreprises", "Catalogo delle aziende", "Catálogo de empresas"],
  "(optional)": [
    "(optional)",
    "(facultatif)",
    "(facoltativo)",
    "(opcional)"
  ],
  "+ New search": [
    "+ Neue Suche",
    "+ Nouvelle recherche",
    "+ Nuova ricerca",
    "+ Nueva búsqueda"
  ],
  "A little more to go on.": [
    "Noch ein paar Angaben.",
    "Quelques précisions.",
    "Qualche dettaglio in più.",
    "Un poco más de información."
  ],
  "A particular division or career page": [
    "Eine bestimmte Sparte oder Karriereseite",
    "Une filiale ou une page carrière précise",
    "Una divisione o pagina carriere specifica",
    "Una división o página de empleo concreta"
  ],
  "Accept these limitations": [
    "Diese Einschränkungen akzeptieren",
    "Accepter ces limites",
    "Accetta queste limitazioni",
    "Aceptar estas limitaciones"
  ],
  "All companies": [
    "Alle Unternehmen",
    "Toutes les entreprises",
    "Tutte le aziende",
    "Todas las empresas"
  ],
  "Back to search ↗": [
    "Zurück zur Suche ↗",
    "Retour à la recherche ↗",
    "Torna alla ricerca ↗",
    "Volver a la búsqueda ↗"
  ],
  "Back to top": [
    "Nach oben",
    "Retour en haut",
    "Torna in alto",
    "Volver arriba"
  ],
  "Be as specific as you need. Every nuance shapes your search.": [
    "Sei so genau, wie du möchtest. Jede Nuance fließt in deine Suche ein.",
    "Soyez aussi précis que nécessaire. Chaque nuance compte dans votre recherche.",
    "Sii preciso quanto vuoi. Ogni sfumatura dà forma alla tua ricerca.",
    "Sé tan específico como necesites. Cada detalle cuenta en tu búsqueda."
  ],
  "Beat the": [
    "Schluss mit",
    "Fini le",
    "Basta",
    "Supera el"
  ],
  "Before signing in, read our": [
    "Lies vor der Anmeldung unsere",
    "Avant de vous connecter, lisez :",
    "Prima di accedere, leggi:",
    "Antes de iniciar sesión, lee:"
  ],
  "See monitored companies": [
    "Überwachte Unternehmen ansehen",
    "Voir les entreprises que nous suivons",
    "Vedi le aziende monitorate",
    "Ver empresas monitorizadas"
  ],
  "Cancel deleting search": [
    "Löschen abbrechen",
    "Annuler la suppression",
    "Annulla l’eliminazione della ricerca",
    "Cancelar eliminación"
  ],
  "Check again": [
    "Erneut prüfen",
    "Vérifier à nouveau",
    "Controlla di nuovo",
    "Comprobar de nuevo"
  ],
  "Check company website ↗": [
    "Unternehmenswebsite prüfen ↗",
    "Consulter le site de l’entreprise ↗",
    "Consulta il sito dell’azienda ↗",
    "Consultar la web de la empresa ↗"
  ],
  "Check for new positions": [
    "Nach neuen Stellen suchen",
    "Vérifier les nouvelles offres",
    "Controlla le nuove posizioni",
    "Comprobar nuevas ofertas"
  ],
  "Clear sources.": [
    "Klare Quellen.",
    "Des sources claires.",
    "Fonti chiare.",
    "Fuentes claras."
  ],
  "Close settings": [
    "Einstellungen schließen",
    "Fermer les réglages",
    "Chiudi le impostazioni",
    "Cerrar ajustes"
  ],
  "Close sign in": [
    "Anmeldung schließen",
    "Fermer la fenêtre de connexion",
    "Chiudi l’accesso",
    "Cerrar inicio de sesión"
  ],
  "Companies": [
    "Unternehmen",
    "Entreprises",
    "Aziende",
    "Empresas"
  ],
  "Company name or website": [
    "Unternehmensname oder Website",
    "Nom ou site de l’entreprise",
    "Nome o sito dell’azienda",
    "Nombre o web de la empresa"
  ],
  "The search for this company was interrupted. You can try again now.": [
    "Die Suche nach diesem Unternehmen wurde unterbrochen. Du kannst es jetzt erneut versuchen.",
    "La recherche de cette entreprise a été interrompue. Vous pouvez réessayer dès maintenant.",
    "La ricerca di questa azienda è stata interrotta. Puoi riprovare subito.",
    "La búsqueda de esta empresa se ha interrumpido. Puedes volver a intentarlo ahora.",
  ],
  "Company requests are unavailable right now. Please try again later.": [
    "Unternehmensanfragen sind gerade nicht verfügbar. Bitte versuche es später erneut.",
    "Les demandes d’ajout d’entreprise sont momentanément indisponibles. Réessayez plus tard.",
    "Le richieste di aziende non sono disponibili al momento. Riprova più tardi.",
    "Las solicitudes de empresas no están disponibles ahora. Inténtalo más tarde."
  ],
  "Confirm it’s the one": [
    "Das Unternehmen bestätigen",
    "Confirmer l’entreprise",
    "Conferma che è quella giusta",
    "Confirma que es la correcta"
  ],
  "Continue ↗": [
    "Weiter ↗",
    "Continuer ↗",
    "Continua ↗",
    "Continuar ↗"
  ],
  "Delete account": [
    "Konto löschen",
    "Supprimer le compte",
    "Elimina l’account",
    "Eliminar la cuenta"
  ],
  "Delete search": [
    "Suche löschen",
    "Supprimer la recherche",
    "Elimina la ricerca",
    "Eliminar búsqueda"
  ],
  "Delete this search?": [
    "Diese Suche löschen?",
    "Supprimer cette recherche ?",
    "Eliminare questa ricerca?",
    "¿Eliminar esta búsqueda?"
  ],
  "Delete your account?": [
    "Dein Konto löschen?",
    "Supprimer votre compte ?",
    "Eliminare il tuo account?",
    "¿Eliminar tu cuenta?"
  ],
  "Employer / source": [
    "Arbeitgeber / Quelle",
    "Employeur / source",
    "Datore di lavoro / fonte",
    "Empresa / fuente"
  ],
  "Find a company": [
    "Unternehmen finden",
    "Trouver une entreprise",
    "Trova un’azienda",
    "Buscar una empresa"
  ],
  "First seen": [
    "Zuerst gesehen",
    "Première détection",
    "Prima rilevazione",
    "Primera detección"
  ],
  "Fresh jobs.": [
    "Frische Jobs.",
    "Des offres récentes.",
    "Offerte recenti.",
    "Ofertas recientes."
  ],
  "Fresh listings, straight from company career pages. See every company we monitor.": [
    "Aktuelle Stellen direkt von den Karriereseiten der Unternehmen. Sieh dir alle Unternehmen an, die wir überwachen.",
    "Des offres récentes provenant des pages carrière des entreprises. Découvrez toutes les entreprises que nous suivons.",
    "Offerte recenti, direttamente dalle pagine carriere delle aziende. Scopri tutte le aziende che monitoriamo.",
    "Ofertas recientes de las páginas de empleo de las empresas. Consulta todas las empresas que monitorizamos."
  ],
  "Fresh work.": [
    "Frische Jobs.",
    "Des postes récents.",
    "Offerte recenti.",
    "Ofertas recientes."
  ],
  "Good coverage starts with being clear about it.": [
    "Gute Abdeckung beginnt mit Transparenz.",
    "Une bonne couverture commence par la transparence.",
    "Una buona copertura parte dalla trasparenza.",
    "Una buena cobertura empieza por la transparencia."
  ],
  "Help grow the edition.": [
    "Hilf, die Ausgabe zu erweitern.",
    "Aidez à enrichir l’édition.",
    "Aiutaci ad ampliare l’edizione.",
    "Ayuda a ampliar la edición."
  ],
  "Hiring over time.": [
    "Stellen im Zeitverlauf.",
    "Les offres dans le temps.",
    "Offerte nel tempo.",
    "Ofertas a lo largo del tiempo."
  ],
  "Hiring report": [
    "Stellenbericht",
    "Rapport de recrutement",
    "Rapporto sulle offerte",
    "Informe de empleo"
  ],
  "Incomplete coverage": [
    "Unvollständige Abdeckung",
    "Couverture incomplète",
    "Copertura incompleta",
    "Cobertura incompleta"
  ],
  "Just in.": [
    "Gerade neu.",
    "Tout juste arrivé.",
    "Appena arrivate.",
    "Recién llegadas."
  ],
  "Justup home": [
    "Justup Startseite",
    "Accueil Justup",
    "Home di Justup",
    "Inicio de Justup"
  ],
  "Keep account": [
    "Konto behalten",
    "Conserver le compte",
    "Mantieni l’account",
    "Conservar la cuenta"
  ],
  "Keep search": [
    "Suche behalten",
    "Conserver la recherche",
    "Mantieni la ricerca",
    "Mantener búsqueda"
  ],
  "Last 14 days": [
    "Letzte 14 Tage",
    "14 derniers jours",
    "Ultimi 14 giorni",
    "Últimos 14 días"
  ],
  "Legal": [
    "Rechtliches",
    "Informations légales",
    "Informazioni legali",
    "Información legal"
  ],
  "Main navigation": [
    "Hauptnavigation",
    "Navigation principale",
    "Navigazione principale",
    "Navegación principal"
  ],
  "More details": [
    "Weitere Angaben",
    "Plus de détails",
    "Altri dettagli",
    "Más detalles"
  ],
  "Company name": [
    "Name des Unternehmens",
    "Nom de l’entreprise",
    "Nome dell’azienda",
    "Nombre de la empresa"
  ],
  "New": [
    "Neu",
    "Nouveau",
    "Nuovo",
    "Nueva"
  ],
  "Newest first": [
    "Neueste zuerst",
    "Plus récentes d’abord",
    "Prima le più recenti",
    "Más recientes primero"
  ],
  "No confirmed match.": [
    "Kein bestätigter Treffer.",
    "Aucune correspondance confirmée.",
    "Nessuna corrispondenza confermata.",
    "No hay coincidencia confirmada."
  ],
  "No paid placement.": [
    "Keine bezahlte Platzierung.",
    "Aucun placement payant.",
    "Nessun posizionamento a pagamento.",
    "Sin posiciones de pago."
  ],
  "Not met:": [
    "Nicht erfüllt:",
    "Non satisfait :",
    "Non soddisfatto:",
    "No cumplido:"
  ],
  "Not this company": [
    "Nicht dieses Unternehmen",
    "Ce n’est pas la bonne",
    "Non è questa azienda",
    "No es esta empresa"
  ],
  "Open": [
    "Öffnen",
    "Ouvrir",
    "Apri",
    "Abrir"
  ],
  "Opening the company report…": [
    "Stellenbericht wird geöffnet…",
    "Ouverture du rapport de recrutement…",
    "Apertura del rapporto dell’azienda…",
    "Abriendo el informe de la empresa…"
  ],
  "Page not found.": [
    "Seite nicht gefunden.",
    "Page introuvable.",
    "Pagina non trovata.",
    "Página no encontrada."
  ],
  "Position": [
    "Stelle",
    "Poste",
    "Posizione",
    "Puesto"
  ],
  "Positions": [
    "Stellen",
    "Offres",
    "Posizioni",
    "Ofertas"
  ],
  "Privacy": [
    "Datenschutz",
    "Confidentialité",
    "Privacy",
    "Privacidad"
  ],
  "Privacy notice": [
    "Datenschutzhinweise",
    "Notice de confidentialité",
    "Informativa sulla privacy",
    "Aviso de privacidad"
  ],
  "Reconnect": [
    "Neu verbinden",
    "Rétablir la connexion",
    "Riconnetti",
    "Reconectar"
  ],
  "Your system motion preference is also respected.": ["Die Bewegungseinstellung deines Systems wird ebenfalls berücksichtigt.", "La préférence d’animation du système est également respectée.", "Viene rispettata anche la preferenza di movimento del sistema.", "También se respeta la preferencia de movimiento del sistema."],
  "Reduce motion": [
    "Bewegung reduzieren",
    "Réduire les animations",
    "Riduci le animazioni",
    "Reducir movimiento"
  ],
  "Report unavailable.": [
    "Bericht nicht verfügbar.",
    "Rapport indisponible.",
    "Rapporto non disponibile.",
    "Informe no disponible."
  ],
  "Request a company": [
    "Unternehmen anfragen",
    "Demander une entreprise",
    "Richiedi un’azienda",
    "Solicitar una empresa"
  ],
  "Request a company +": [
    "Unternehmen anfragen +",
    "Demander une entreprise +",
    "Richiedi un’azienda +",
    "Solicitar una empresa +"
  ],
  "Request this company ↗": [
    "Dieses Unternehmen anfragen ↗",
    "Demander cette entreprise ↗",
    "Richiedi questa azienda ↗",
    "Solicitar esta empresa ↗"
  ],
  "Request unavailable.": [
    "Anfrage nicht verfügbar.",
    "Demande indisponible.",
    "Richiesta non disponibile.",
    "Solicitud no disponible."
  ],
  "Retry": [
    "Erneut versuchen",
    "Réessayer",
    "Riprova",
    "Reintentar"
  ],
  "Saved searches": [
    "Gespeicherte Suchen",
    "Recherches enregistrées",
    "Ricerche salvate",
    "Búsquedas guardadas"
  ],
  "Search": [
    "Suchen",
    "Rechercher",
    "Cerca",
    "Buscar"
  ],
  "Send us a lead": [
    "Gib uns einen Hinweis",
    "Envoyez-nous une piste",
    "Inviaci una segnalazione",
    "Envíanos una pista"
  ],
  "Settings": [
    "Einstellungen",
    "Réglages",
    "Impostazioni",
    "Ajustes"
  ],
  "Sign in": [
    "Anmelden",
    "Se connecter",
    "Accedi",
    "Entrar"
  ],
  "Skip to content": [
    "Zum Inhalt",
    "Aller au contenu",
    "Vai al contenuto",
    "Ir al contenido"
  ],
  "Start again": [
    "Neu beginnen",
    "Recommencer",
    "Ricomincia",
    "Empezar de nuevo"
  ],
  "THE JUSTUP WAY": [
    "DER JUSTUP-WEG",
    "LA MÉTHODE JUSTUP",
    "IL METODO JUSTUP",
    "EL MÉTODO JUSTUP"
  ],
  "The service returned an unknown request state.": [
    "Der Dienst hat einen unbekannten Anfragestatus zurückgegeben.",
    "Le service a renvoyé un état de demande inconnu.",
    "Il servizio ha restituito uno stato di richiesta sconosciuto.",
    "El servicio devolvió un estado de solicitud desconocido."
  ],
  "The sources.": [
    "Die Quellen.",
    "Les sources.",
    "Le fonti.",
    "Las fuentes."
  ],
  "Your subscription ends at once.": [
    "Dein Abo endet sofort.",
    "Votre abonnement prend fin immédiatement.",
    "Il tuo abbonamento termina subito.",
    "Tu suscripción termina de inmediato."
  ],
  "Your subscription ends at once. Paid access until {date} is lost.": [
    "Dein Abo endet sofort. Der bezahlte Zugang bis {date} geht verloren.",
    "Votre abonnement prend fin immédiatement. L’accès payé jusqu’au {date} est perdu.",
    "Il tuo abbonamento termina subito. L’accesso pagato fino al giorno {date} va perso.",
    "Tu suscripción termina de inmediato. El acceso pagado hasta el {date} se pierde."
  ],
  "This deletes your account and saved data. Read the": [
    "Damit löschst du dein Konto und deine gespeicherten Daten. Lies die",
    "Cette action supprime votre compte et vos données enregistrées. Consultez la",
    "Questa azione elimina il tuo account e i dati salvati. Leggi la",
    "Esto elimina tu cuenta y tus datos guardados. Lee el"
  ],
  "This search needs your decision.": [
    "Diese Suche braucht deine Entscheidung.",
    "Cette recherche nécessite votre décision.",
    "Questa ricerca richiede una tua decisione.",
    "Esta búsqueda necesita tu decisión."
  ],
  "Try again": [
    "Erneut versuchen",
    "Réessayer",
    "Riprova",
    "Volver a intentar"
  ],
  "Try another lead": [
    "Anderen Hinweis versuchen",
    "Essayer une autre piste",
    "Prova un’altra segnalazione",
    "Probar otra pista"
  ],
  "Licences": ["Lizenzen", "Licences", "Licenze", "Licencias"],
  "Terms": [
    "Nutzungsbedingungen",
    "Conditions d’utilisation",
    "Condizioni d’uso",
    "Condiciones de uso"
  ],
  "PLUS": ["PLUS", "PLUS", "PLUS", "PLUS"],
  "FREE WEEK": ["KOSTENLOSE WOCHE", "SEMAINE GRATUITE", "SETTIMANA GRATUITA", "SEMANA GRATIS"],
  "WELCOME MONTH": ["WILLKOMMENSMONAT", "MOIS DE BIENVENUE", "MESE DI BENVENUTO", "MES DE BIENVENIDA"],
  "FREE": ["KOSTENLOS", "GRATUIT", "GRATIS", "GRATIS"],
  "WANTED": [
    "GESUCHT",
    "RECHERCHÉES",
    "CERCASI",
    "SE BUSCAN"
  ],
  "Website, industry, or the full name": [
    "Website, Branche oder vollständiger Name",
    "Site, secteur ou nom complet",
    "Sito, settore o nome completo",
    "Web, sector o nombre completo"
  ],
  "What to include": [
    "Was soll erfasst werden?",
    "Que faut-il inclure ?",
    "Cosa includere",
    "Qué incluir"
  ],
  "DIRECT FROM COMPANY CAREER PAGES": [
    "DIREKT VON DEN KARRIERESEITEN DER UNTERNEHMEN",
    "DIRECTEMENT DEPUIS LES PAGES CARRIÈRE DES ENTREPRISES",
    "DIRETTAMENTE DALLE PAGINE CARRIERE DELLE AZIENDE",
    "DIRECTAMENTE DE LAS PÁGINAS DE EMPLEO DE LAS EMPRESAS"
  ],
  "NEW SEARCH": [
    "NEUE SUCHE",
    "NOUVELLE RECHERCHE",
    "NUOVA RICERCA",
    "NUEVA BÚSQUEDA"
  ],
  "New search": [
    "Neue Suche",
    "Nouvelle recherche",
    "Nuova ricerca",
    "Nueva búsqueda"
  ],
  "Tell us your role, location and anything that matters.": [
    "Nenne Rolle, Ort und alles, was dir wichtig ist.",
    "Indiquez le rôle, le lieu et ce qui compte pour vous.",
    "Indica il ruolo, il luogo e tutto ciò che conta per te.",
    "Indica el puesto, el lugar y lo que te importa."
  ],
  "YOUR SEARCHES": [
    "DEINE SUCHEN",
    "VOS RECHERCHES",
    "LE TUE RICERCHE",
    "TUS BÚSQUEDAS"
  ],
  "Yes, that’s the one ↗": [
    "Ja, das ist es ↗",
    "Oui, c’est la bonne ↗",
    "Sì, è quella giusta ↗",
    "Sí, es la correcta ↗"
  ],
  "Your Justup edition": [
    "Deine Justup-Ausgabe",
    "Votre édition Justup",
    "La tua edizione Justup",
    "Tu edición Justup"
  ],
  "Your account": [
    "Dein Konto",
    "Votre compte",
    "Il tuo account",
    "Tu cuenta"
  ],
  "Your edition": [
    "Deine Ausgabe",
    "Votre édition",
    "La tua edizione",
    "Tu edición"
  ],
  "Your edition awaits.": [
    "Deine Ausgabe wartet.",
    "Votre édition vous attend.",
    "La tua edizione ti aspetta.",
    "Tu edición te espera."
  ],
  "Your next role could be": [
    "Deine nächste Stelle könnte",
    "Votre prochain poste pourrait être",
    "Il tuo prossimo lavoro potrebbe essere",
    "Tu próximo empleo podría estar"
  ],
  "and": [
    "und",
    "et",
    "e",
    "y"
  ],
  "at a company we don’t": [
    "bei einem Unternehmen sein,",
    "dans une entreprise que nous",
    "in un’azienda che non",
    "en una empresa que aún"
  ],
  "endless scroll.": [
    "endlosem Scrollen.",
    "défilement sans fin.",
    "scorrere senza fine.",
    "scroll infinito."
  ],
  "for retention details.": [
    "für Einzelheiten zur Aufbewahrung.",
    "pour les détails de conservation.",
    "per i dettagli sulla conservazione.",
    "para conocer los detalles de conservación."
  ],
  "know about. Yet.": [
    "das wir noch nicht kennen.",
    "ne connaissons pas encore.",
    "conosciamo ancora.",
    "no conocemos."
  ],
  "← Back to search": [
    "← Zurück zur Suche",
    "← Retour à la recherche",
    "← Torna alla ricerca",
    "← Volver a la búsqueda"
  ],
  "← Company catalogue": [
    "← Unternehmenskatalog",
    "← Catalogue des entreprises",
    "← Catalogo delle aziende",
    "← Catálogo de empresas"
  ],
  "Interface language": [
    "Sprache der Oberfläche",
    "Langue de l’interface",
    "Lingua dell’interfaccia",
    "Idioma de la interfaz"
  ],
  "CONNECTING": [
    "VERBINDUNG…",
    "CONNEXION",
    "CONNESSIONE",
    "CONECTANDO"
  ],
  "LIVE EDITION": [
    "LIVE-AUSGABE",
    "ÉDITION EN DIRECT",
    "EDIZIONE IN DIRETTA",
    "EDICIÓN EN DIRECTO"
  ],
  "SERVICE UNAVAILABLE": [
    "DIENST NICHT VERFÜGBAR",
    "SERVICE INDISPONIBLE",
    "SERVIZIO NON DISPONIBILE",
    "SERVICIO NO DISPONIBLE"
  ],
  "Connecting to the edition…": [
    "Verbindung zur Ausgabe…",
    "Connexion à l’édition…",
    "Connessione all’edizione…",
    "Conectando con la edición…"
  ],
  "You’re signed in. Your edition is ready.": ["Du bist angemeldet. Deine Ausgabe ist bereit.", "Vous êtes connecté. Votre édition est prête.", "Hai effettuato l’accesso. La tua edizione è pronta.", "Has iniciado sesión. Tu edición está lista."],
  "You’re signed in. You’re following {company}.": ["Du bist angemeldet. Du folgst {company}.", "Vous êtes connecté. Vous suivez {company}.", "Hai effettuato l’accesso. Ora segui {company}.", "Has iniciado sesión. Sigues a {company}."],
  "You’re signed in. Priority requested for {company}.": ["Du bist angemeldet. Priorität für {company} angefragt.", "Vous êtes connecté. Priorité demandée pour {company}.", "Hai effettuato l’accesso. Priorità richiesta per {company}.", "Has iniciado sesión. Prioridad solicitada para {company}."],
  "You’re signed in. Your access does not include priority for companies.": ["Du bist angemeldet. Dein Zugang umfasst keine Priorität für Unternehmen.", "Vous êtes connecté. Votre accès ne comprend pas la priorité pour les entreprises.", "Hai effettuato l’accesso. Il tuo accesso non include la priorità per le aziende.", "Has iniciado sesión. Tu acceso no incluye la prioridad para empresas."],
  "You’re no longer signed in on this device.": ["Du bist auf diesem Gerät nicht mehr angemeldet.", "Vous n’êtes plus connecté sur cet appareil.", "La sessione su questo dispositivo è terminata.", "Ya no tienes la sesión iniciada en este dispositivo."],
  "This address had no account, so we created a new one.": ["Zu dieser Adresse gab es kein Konto, deshalb haben wir ein neues erstellt.", "Cette adresse n’avait pas de compte, nous en avons donc créé un nouveau.", "Questo indirizzo non aveva un account, quindi ne abbiamo creato uno nuovo.", "Esta dirección no tenía cuenta, así que hemos creado una nueva."],
  "You’re signed out.": ["Du bist abgemeldet.", "Vous êtes déconnecté.", "Hai chiuso la sessione.", "Has cerrado sesión."],
  "Your account has been deleted.": ["Dein Konto wurde gelöscht.", "Votre compte a été supprimé.", "Il tuo account è stato eliminato.", "Tu cuenta se ha eliminado."],
  "Your session expired. Sign in again.": ["Deine Sitzung ist abgelaufen. Melde dich erneut an.", "Votre session a expiré. Reconnectez-vous.", "La sessione è scaduta. Accedi di nuovo.", "Tu sesión ha caducado. Inicia sesión de nuevo."],
  "Your session expired. Reconnect before signing in again.": [
    "Deine Sitzung ist abgelaufen. Stelle die Verbindung wieder her, bevor du dich erneut anmeldest.",
    "Votre session a expiré. Rétablissez la connexion au service avant de vous reconnecter à votre compte.",
    "La sessione è scaduta. Riconnettiti al servizio prima di accedere di nuovo.",
    "Tu sesión ha caducado. Vuelve a conectarte antes de iniciar sesión."
  ],
  "Checking account access…": [
    "Kontozugriff wird geprüft…",
    "Vérification de l’accès au compte…",
    "Verifica dell’accesso all’account…",
    "Comprobando el acceso a la cuenta…"
  ],
  "Signing out…": [
    "Du wirst abgemeldet…",
    "Déconnexion…",
    "Disconnessione…",
    "Cerrando sesión…"
  ],
  "Sign out other devices": ["Andere Geräte abmelden", "Déconnecter les autres appareils", "Disconnetti gli altri dispositivi", "Cerrar sesión en otros dispositivos"],
  "Signing out other devices…": ["Andere Geräte werden abgemeldet…", "Déconnexion des autres appareils…", "Disconnessione degli altri dispositivi…", "Cerrando sesión en otros dispositivos…"],
  "Other devices are signed out.": ["Andere Geräte sind abgemeldet.", "Les autres appareils sont déconnectés.", "Gli altri dispositivi sono disconnessi.", "Se ha cerrado la sesión en los demás dispositivos."],
  "A more recent sign-in is active on another device. Log out and sign in again here, then sign out other devices.": [
    "Auf einem anderen Gerät ist eine neuere Anmeldung aktiv. Melde dich hier ab und wieder an und melde dann die anderen Geräte ab.",
    "Une connexion plus récente est active sur un autre appareil. Déconnectez-vous et reconnectez-vous ici, puis déconnectez les autres appareils.",
    "Su un altro dispositivo è attivo un accesso più recente. Esci e accedi di nuovo qui, poi disconnetti gli altri dispositivi.",
    "Hay un inicio de sesión más reciente en otro dispositivo. Cierra la sesión y vuelve a entrar aquí; después, cierra la sesión en los demás dispositivos."
  ],
  "If you think this browser’s own sign-in was copied, log out here too.": [
    "Wenn du glaubst, dass die Anmeldung dieses Browsers selbst kopiert wurde, melde dich auch hier ab.",
    "Si vous pensez que la connexion de ce navigateur a elle-même été copiée, déconnectez-vous ici aussi.",
    "Se pensi che l’accesso di questo stesso browser sia stato copiato, esci anche qui.",
    "Si crees que se ha copiado el inicio de sesión de este mismo navegador, cierra la sesión también aquí."
  ],
  "Deleting your account…": [
    "Dein Konto wird gelöscht…",
    "Suppression de votre compte…",
    "Eliminazione del tuo account…",
    "Eliminando tu cuenta…"
  ],
  "By continuing, you accept the Terms and confirm that you are at least 18 and legally able to do so.": [
    "Wenn du fortfährst, stimmst du den Nutzungsbedingungen zu und bestätigst, dass du mindestens 18 Jahre alt bist und ihnen rechtswirksam zustimmen kannst.",
    "En continuant, vous acceptez les conditions d’utilisation et confirmez avoir au moins 18 ans et pouvoir légalement les accepter.",
    "Continuando, accetti le condizioni d’uso e confermi di avere almeno 18 anni e di poterle accettare legalmente.",
    "Al continuar, aceptas las condiciones de uso y confirmas que tienes al menos 18 años y que puedes aceptarlas legalmente."
  ],
  "Accept the current Terms to continue.": [
    "Stimme den aktuellen Nutzungsbedingungen zu, um fortzufahren.",
    "Acceptez les conditions d’utilisation actuelles pour continuer.",
    "Accetta le condizioni d’uso attuali per continuare.",
    "Acepta las condiciones de uso actuales para continuar."
  ],
  "Read the Terms": [
    "Nutzungsbedingungen lesen",
    "Lire les conditions d’utilisation",
    "Leggi le condizioni d’uso",
    "Leer las condiciones de uso"
  ],
  "Saved search": [
    "Gespeicherte Suche",
    "Recherche enregistrée",
    "Ricerca salvata",
    "Búsqueda guardada"
  ],
  "search": [
    "Suche",
    "recherche",
    "ricerca",
    "búsqueda"
  ],
  "Delete {title}": [
    "{title} löschen",
    "Supprimer {title}",
    "Elimina {title}",
    "Eliminar {title}"
  ],
  "Your search": [
    "Deine Suche",
    "Votre recherche",
    "La tua ricerca",
    "Tu búsqueda"
  ],
  "What work are you looking for?": [
    "Welche Arbeit suchst du?",
    "Quel travail recherchez-vous ?",
    "Che lavoro stai cercando?",
    "¿Qué trabajo buscas?"
  ],
  "Search is unavailable right now. Try again later.": [
    "Die Suche ist gerade nicht möglich. Versuche es später erneut.",
    "La recherche est momentanément indisponible. Réessayez plus tard.",
    "La ricerca non è disponibile al momento. Riprova più tardi.",
    "No se puede buscar ahora. Vuelve a intentarlo más tarde."
  ],
  "Search interpretation is unavailable right now. Your accepted searches remain available.": [
    "Die Suchauswertung ist gerade nicht verfügbar. Deine bestätigten Suchen bleiben verfügbar.",
    "L’interprétation des recherches est momentanément indisponible. Vos recherches validées restent accessibles.",
    "L’interpretazione della ricerca non è disponibile al momento. Le ricerche confermate restano accessibili.",
    "La interpretación de búsquedas no está disponible en este momento. Tus búsquedas aceptadas siguen disponibles."
  ],
  "Some requirements cannot be applied.": [
    "Einige Anforderungen lassen sich nicht anwenden.",
    "Certains critères ne peuvent pas être appliqués.",
    "Alcuni requisiti non possono essere applicati.",
    "No se pueden aplicar algunos requisitos."
  ],
  "not supported": [
    "nicht unterstützt",
    "non pris en charge",
    "non supportato",
    "no compatible"
  ],
  "“{title}” will be removed from your searches.": [
    "„{title}“ wird aus deinen Suchen entfernt.",
    "« {title} » sera supprimée de vos recherches.",
    "“{title}” verrà rimossa dalle tue ricerche.",
    "“{title}” se eliminará de tus búsquedas."
  ],
  "You can start a new search afterward.": [
    "Danach kannst du eine neue Suche starten.",
    "Vous pourrez ensuite lancer une nouvelle recherche.",
    "Potrai poi avviare una nuova ricerca.",
    "Después puedes empezar otra búsqueda."
  ],
  "Listings are out of date. Results return with the next update.": [
    "Die Stellen sind nicht aktuell. Mit der nächsten Aktualisierung erscheinen wieder Ergebnisse.",
    "Les offres ne sont pas à jour. Les résultats reviendront avec la prochaine mise à jour.",
    "Le offerte non sono aggiornate. I risultati torneranno con il prossimo aggiornamento.",
    "Las ofertas no están actualizadas. Los resultados volverán con la próxima actualización."
  ],
  "Requirement checks failed. These positions are not included.": [
    "Die Anforderungsprüfung ist fehlgeschlagen. Diese Stellen sind nicht enthalten.",
    "La vérification des critères a échoué. Ces postes ne sont pas inclus.",
    "La verifica dei requisiti non è riuscita. Queste posizioni non sono incluse.",
    "La comprobación de requisitos ha fallado. Estas ofertas no se incluyen."
  ],
  "You have reached today’s limit for AI filter checks. Checks are back at {time}.": [
    "Du hast das heutige Limit für Prüfungen des KI-Filters erreicht. Ab {time} Uhr gibt es wieder welche.",
    "Vous avez atteint la limite de vérifications du filtre IA pour aujourd’hui. Elles seront de nouveau disponibles à {time}.",
    "Hai raggiunto il limite di verifiche del filtro IA per oggi. Tornano disponibili alle ore {time}.",
    "Has alcanzado el límite de comprobaciones del filtro de IA de hoy. Disponibles de nuevo: {time}."
  ],
  "You have reached today’s limit for company requests. New requests are back at {time}.": [
    "Du hast das heutige Limit für Unternehmensanfragen erreicht. Ab {time} Uhr sind wieder neue möglich.",
    "Vous avez atteint la limite de demandes d’ajout d’entreprise pour aujourd’hui. De nouvelles demandes seront possibles à partir de {time}.",
    "Hai raggiunto il limite di richieste di aziende per oggi. Tornano disponibili alle ore {time}.",
    "Has alcanzado el límite de solicitudes de empresas de hoy. Disponibles de nuevo: {time}."
  ],
  "Today’s free AI filter checks are used up. They are back at {time}.": [
    "Die kostenlosen Prüfungen des KI-Filters für heute sind aufgebraucht. Ab {time} Uhr gibt es wieder welche.",
    "Les vérifications gratuites du filtre IA du jour sont épuisées. Elles seront de nouveau disponibles à {time}.",
    "Le verifiche gratuite del filtro IA per oggi sono esaurite. Tornano disponibili alle ore {time}.",
    "Las comprobaciones gratuitas del filtro de IA de hoy se han agotado. Disponibles de nuevo: {time}."
  ],
  "Free AI filter checks have reached their limit for the last 32 days. Try again later.": [
    "Die kostenlosen Prüfungen des KI-Filters haben ihr Limit für die letzten 32 Tage erreicht. Versuche es später erneut.",
    "Les vérifications gratuites du filtre IA ont atteint leur limite pour les 32 derniers jours. Réessayez plus tard.",
    "Le verifiche gratuite del filtro IA hanno raggiunto il limite per gli ultimi 32 giorni. Riprova più tardi.",
    "Las comprobaciones gratuitas del filtro de IA han alcanzado el límite de los últimos 32 días. Vuelve a intentarlo más tarde."
  ],
  "The AI filter has reached its limit for the last 32 days. Try again in a few days.": [
    "Der KI-Filter hat sein Limit für die letzten 32 Tage erreicht. Versuche es in ein paar Tagen erneut.",
    "Le filtre IA a atteint sa limite pour les 32 derniers jours. Réessayez dans quelques jours.",
    "Il filtro IA ha raggiunto il limite per gli ultimi 32 giorni. Riprova tra qualche giorno.",
    "El filtro de IA ha alcanzado el límite de los últimos 32 días. Vuelve a intentarlo en unos días."
  ],
  "The AI filter has reached today’s limit for searches without an account. It is back at {time}.": [
    "Der KI-Filter hat das heutige Limit für Suchen ohne Konto erreicht. Ab {time} Uhr läuft er wieder.",
    "Le filtre IA a atteint la limite du jour pour les recherches sans compte. Il reprend à {time}.",
    "Il filtro IA ha raggiunto il limite di oggi per le ricerche senza account. Riprende alle ore {time}.",
    "El filtro de IA ha alcanzado el límite de hoy para búsquedas sin cuenta. Disponible de nuevo: {time}."
  ],
  "The AI filter has reached its 32-day limit for searches without an account. Try again later.": [
    "Der KI-Filter hat das Limit der letzten 32 Tage für Suchen ohne Konto erreicht. Versuche es später erneut.",
    "Le filtre IA a atteint la limite des 32 derniers jours pour les recherches sans compte. Réessayez plus tard.",
    "Il filtro IA ha raggiunto il limite degli ultimi 32 giorni per le ricerche senza account. Riprova più tardi.",
    "El filtro de IA ha alcanzado el límite de los últimos 32 días para búsquedas sin cuenta. Vuelve a intentarlo más tarde."
  ],
  "The AI filter has reached today’s limit. It is back at {time}.": [
    "Der KI-Filter hat sein Tageslimit erreicht. Ab {time} Uhr läuft er wieder.",
    "Le filtre IA a atteint sa limite du jour. Il reprend à {time}.",
    "Il filtro IA ha raggiunto il limite di oggi. Riprende alle ore {time}.",
    "El filtro de IA ha alcanzado el límite de hoy. Disponible de nuevo: {time}."
  ],
  "Search paused. There may be more matches.": [
    "Suche pausiert. Es könnte weitere Treffer geben.",
    "Recherche en pause. D’autres résultats sont possibles.",
    "Ricerca in pausa. Potrebbero esserci altre offerte.",
    "Búsqueda en pausa. Puede haber más resultados."
  ],
  "These are the matches so far. Newer positions are still being checked.": [
    "Das sind die bisherigen Treffer. Neuere Stellen werden noch geprüft.",
    "Voici les résultats trouvés jusqu’ici. Des offres plus récentes sont en cours de vérification.",
    "Questi sono i risultati trovati finora. Le offerte più recenti sono ancora in fase di verifica.",
    "Estas son las coincidencias encontradas hasta ahora. Aún se están comprobando ofertas más recientes."
  ],
  "These are the matches so far. Newer positions are not all checked yet.": [
    "Das sind die bisherigen Treffer. Neuere Stellen sind noch nicht alle geprüft.",
    "Voici les résultats trouvés jusqu’ici. Les offres plus récentes ne sont pas encore toutes vérifiées.",
    "Questi sono i risultati trovati finora. Non tutte le offerte più recenti sono state verificate.",
    "Estas son las coincidencias encontradas hasta ahora. Aún no se han comprobado todas las ofertas más recientes."
  ],
  "Some positions lacked enough evidence to confirm a match.": [
    "Bei einigen Stellen reichten die Angaben nicht aus, um einen Treffer zu bestätigen.",
    "Pour certains postes, les informations disponibles n’ont pas permis de confirmer une correspondance.",
    "Per alcune posizioni, le informazioni disponibili non erano sufficienti a confermare una corrispondenza.",
    "En algunas ofertas faltaba información para confirmar que cumplían los requisitos."
  ],
  "There may be more matches.": [
    "Es könnte weitere Treffer geben.",
    "D’autres résultats sont possibles.",
    "Potrebbero esserci altre offerte.",
    "Puede haber más resultados."
  ],
  "Check the latest results without changing your search.": [
    "Prüfe die neuesten Ergebnisse, ohne deine Suche zu ändern.",
    "Consultez les derniers résultats sans modifier votre recherche.",
    "Controlla gli ultimi risultati senza modificare la ricerca.",
    "Consulta los últimos resultados sin cambiar tu búsqueda."
  ],
  "{count} recent match hidden": [
    "{count} neuer Treffer verborgen",
    "{count} offre récente masquée",
    "{count} offerta recente nascosta",
    "{count} coincidencia reciente oculta"
  ],
  "{count} recent matches hidden": [
    "{count} neue Treffer verborgen",
    "{count} offres récentes masquées",
    "{count} offerte recenti nascoste",
    "{count} coincidencias recientes ocultas"
  ],
  "At least {count} recent match hidden": [
    "Mindestens {count} neuer Treffer verborgen",
    "Au moins {count} offre récente masquée",
    "Almeno {count} offerta recente nascosta",
    "Al menos {count} coincidencia reciente oculta"
  ],
  "now": [
    "jetzt",
    "à l’instant",
    "ora",
    "ahora"
  ],
  "Company career page": [
    "Karriereseite des Unternehmens",
    "Page carrière de l’entreprise",
    "Pagina carriere dell’azienda",
    "Página de empleo de la empresa"
  ],
  "Open {title} at {company} in a new tab": [
    "{title} bei {company} in neuem Tab öffnen",
    "Ouvrir {title} chez {company} dans un nouvel onglet",
    "Apri {title} presso {company} in una nuova scheda",
    "Abrir {title} en {company} en una pestaña nueva"
  ],
  "Looking for more matches…": [
    "Weitere Treffer werden gesucht…",
    "Recherche d’autres offres…",
    "Ricerca di altre offerte…",
    "Buscando más coincidencias…"
  ],
  "You’ve reached the back page.": [
    "Du bist auf der letzten Seite.",
    "Vous avez atteint la dernière page.",
    "Hai raggiunto l’ultima pagina.",
    "Has llegado a la última página."
  ],
  "Live updates stay on.": [
    "Live-Updates bleiben aktiv.",
    "Les mises à jour restent actives.",
    "Gli aggiornamenti in tempo reale restano attivi.",
    "Las actualizaciones siguen activas."
  ],
  "No more matches in the last 14 days.": [
    "Keine weiteren Treffer aus den letzten 14 Tagen.",
    "Aucune autre offre correspondante sur les 14 derniers jours.",
    "Nessun’altra offerta negli ultimi 14 giorni.",
    "No hay más coincidencias de los últimos 14 días."
  ],
  "No more older matches.": [
    "Keine weiteren älteren Treffer.",
    "Aucune autre offre plus ancienne.",
    "Nessun’altra offerta meno recente.",
    "No hay más coincidencias anteriores."
  ],
  "The latest matches stay hidden until you have full access.": [
    "Die neuesten Treffer bleiben bis zum vollen Zugang verborgen.",
    "Les dernières offres restent masquées jusqu’à l’accès complet.",
    "Le ultime offerte restano nascoste finché non hai l’accesso completo.",
    "Las últimas coincidencias siguen ocultas hasta tener acceso completo."
  ],
  "No older matches.": [
    "Keine älteren Treffer.",
    "Aucune offre plus ancienne.",
    "Nessuna offerta meno recente.",
    "No hay coincidencias anteriores."
  ],
  "Full access includes the latest eligible matches.": [
    "Voller Zugang umfasst die neuesten passenden Treffer.",
    "L’accès complet inclut les dernières offres correspondantes.",
    "L’accesso completo include le ultime offerte pertinenti.",
    "El acceso completo incluye las últimas coincidencias de tu búsqueda."
  ],
  "No matches for this search.": [
    "Keine Treffer für diese Suche.",
    "Aucun résultat pour cette recherche.",
    "Nessuna offerta per questa ricerca.",
    "No hay coincidencias para esta búsqueda."
  ],
  "Try changing your search, or ask us to add a company.": [
    "Ändere deine Suche oder frage ein Unternehmen an.",
    "Modifiez votre recherche ou demandez une entreprise.",
    "Modifica la ricerca o chiedici di aggiungere un’azienda.",
    "Cambia tu búsqueda o solicita que añadamos una empresa."
  ],
  "Follow a company to start your edition.": [
    "Folge einem Unternehmen für deine Ausgabe.",
    "Suivez une entreprise pour commencer votre édition.",
    "Segui un’azienda per iniziare la tua edizione.",
    "Sigue una empresa para empezar tu edición."
  ],
  "Browse companies ↗": [
    "Unternehmen entdecken ↗",
    "Parcourir les entreprises ↗",
    "Sfoglia le aziende ↗",
    "Explorar empresas ↗"
  ],
  "No matches from your followed companies.": [
    "Keine Treffer bei den Unternehmen, denen du folgst.",
    "Aucune offre dans vos entreprises suivies.",
    "Nessuna offerta dalle aziende che segui.",
    "No hay coincidencias de tus empresas seguidas."
  ],
  "Try changing your search or turn off the followed-company limit.": [
    "Ändere die Suche oder suche nicht nur bei Unternehmen, denen du folgst.",
    "Modifiez la recherche ou désactivez la limite aux entreprises suivies.",
    "Modifica la ricerca o disattiva il limite alle aziende seguite.",
    "Cambia la búsqueda o desactiva el límite a empresas seguidas."
  ],
  "Reading…": [
    "Wird gelesen…",
    "Lecture…",
    "Lettura…",
    "Interpretando…"
  ],
  "Latest matches": [
    "Neueste Treffer",
    "Dernières offres",
    "Ultime offerte",
    "Últimas coincidencias"
  ],
  "See what just came in.": [
    "Sieh, was gerade neu ist.",
    "Découvrez les dernières arrivées.",
    "Scopri le ultime novità.",
    "Descubre lo recién llegado."
  ],
  "Keep your search fresh.": [
    "Halte deine Suche aktuell.",
    "Gardez votre recherche à jour.",
    "Mantieni aggiornata la tua ricerca.",
    "Mantén tu búsqueda al día."
  ],
  "Sign in for a free week of full access. Older matches are available below.": [
    "Melde dich für eine kostenlose Woche mit vollem Zugang an. Ältere Treffer findest du unten.",
    "Connectez-vous pour une semaine gratuite d’accès complet. Des offres plus anciennes sont disponibles ci-dessous.",
    "Accedi per una settimana gratuita di accesso completo. Le offerte meno recenti sono qui sotto.",
    "Entra y disfruta de una semana gratis de acceso completo. Las coincidencias anteriores están disponibles abajo."
  ],
  "Sign in to see the newest matches.": [
    "Melde dich an, um die neuesten Treffer zu sehen.",
    "Connectez-vous pour voir les dernières offres.",
    "Accedi per vedere le offerte più recenti.",
    "Inicia sesión para ver las últimas coincidencias."
  ],
  "Older matches are available below.": [
    "Ältere Treffer findest du unten.",
    "Des offres plus anciennes sont disponibles ci-dessous.",
    "Le offerte meno recenti sono qui sotto.",
    "Las coincidencias anteriores están disponibles abajo."
  ],
  "You have full access.": [
    "Du hast vollen Zugang.",
    "Vous avez un accès complet.",
    "Hai l’accesso completo.",
    "Tienes acceso completo."
  ],
  "You see matches {hours} hours after we first find them. Your searches and followed companies stay saved.": [
    "Du siehst Treffer {hours} Stunden, nachdem wir sie zuerst gefunden haben. Deine Suchen und die Unternehmen, denen du folgst, bleiben gespeichert.",
    "Vous voyez les offres {hours} heures après leur découverte. Vos recherches et entreprises suivies restent enregistrées.",
    "Vedi le offerte {hours} ore dopo che le abbiamo trovate per la prima volta. Le tue ricerche e le aziende seguite restano salvate.",
    "Ves las coincidencias {hours} horas después de que las encontramos por primera vez. Tus búsquedas y empresas seguidas se conservan."
  ],
  "You have full access until {date}. After that, you see matches {hours} hours after we first find them.": [
    "Du hast vollen Zugang bis {date}. Danach siehst du Treffer {hours} Stunden, nachdem wir sie zuerst gefunden haben.",
    "Vous avez un accès complet jusqu’au {date}. Ensuite, vous verrez les offres {hours} heures après leur découverte.",
    "Hai l’accesso completo fino al giorno {date}. Dopo vedrai le offerte {hours} ore dopo che le abbiamo trovate per la prima volta.",
    "Tienes acceso completo hasta el {date}. Después verás las coincidencias {hours} horas después de que las encontremos por primera vez."
  ],
  "Start your free week ↗": [
    "Kostenlose Woche starten ↗",
    "Commencer votre semaine gratuite ↗",
    "Inizia la tua settimana gratuita ↗",
    "Empieza tu semana gratis ↗"
  ],
  "No card required.": [
    "Keine Karte nötig.",
    "Aucune carte requise.",
    "Nessuna carta richiesta.",
    "Sin tarjeta."
  ],
  "Your free period has ended. Subscribe to see the latest matches. Your searches and followed companies stay saved.": [
    "Dein kostenloser Zeitraum ist abgelaufen. Schließe ein Abo ab, um die neuesten Treffer zu sehen. Deine Suchen und die Unternehmen, denen du folgst, bleiben gespeichert.",
    "Votre période gratuite est terminée. Abonnez-vous pour voir les dernières offres. Vos recherches et entreprises suivies restent enregistrées.",
    "Il tuo periodo gratuito è terminato. Abbonati per vedere le ultime offerte. Le tue ricerche e le aziende seguite restano salvate.",
    "Tu periodo gratuito ha terminado. Suscríbete para ver las últimas coincidencias. Tus búsquedas y empresas seguidas se conservan."
  ],
  "Your searches and followed companies stay saved. Subscribe to see the latest matches.": [
    "Deine Suchen und die Unternehmen, denen du folgst, bleiben gespeichert. Schließe ein Abo ab, um die neuesten Treffer zu sehen.",
    "Vos recherches et entreprises suivies restent enregistrées. Abonnez-vous pour consulter les dernières offres.",
    "Le tue ricerche e le aziende seguite restano salvate. Abbonati per vedere le ultime offerte.",
    "Tus búsquedas y empresas seguidas se conservan. Suscríbete para ver las últimas coincidencias."
  ],
  "See Plus plans ↗": [
    "Plus-Abos ansehen ↗",
    "Voir les abonnements Plus ↗",
    "Vedi i piani Plus ↗",
    "Ver planes Plus ↗"
  ],
  "Your free week": [
    "Deine kostenlose Woche",
    "Votre semaine gratuite",
    "La tua settimana gratuita",
    "Tu semana gratis"
  ],
  "Your welcome month": [
    "Dein Willkommensmonat",
    "Votre mois de bienvenue",
    "Il tuo mese di benvenuto",
    "Tu mes de bienvenida"
  ],
  "Full access until {date}.": [
    "Voller Zugang bis {date}.",
    "Accès complet jusqu’au {date}.",
    "Accesso completo fino al giorno {date}.",
    "Acceso completo hasta el {date}."
  ],
  "Explore Plus ↗": [
    "Plus entdecken ↗",
    "Découvrir Plus ↗",
    "Scopri Plus ↗",
    "Descubrir Plus ↗"
  ],
  "At least {count} recent matches hidden": [
    "Mindestens {count} neue Treffer verborgen",
    "Au moins {count} offres récentes masquées",
    "Almeno {count} offerte recenti nascoste",
    "Al menos {count} coincidencias recientes ocultas"
  ],
  "Checking recent hidden matches…": ["Neue verborgene Treffer werden geprüft…", "Vérification des offres récentes masquées…", "Verifica delle offerte recenti nascoste…", "Comprobando coincidencias recientes ocultas…"],
  "The recent hidden-match count is unavailable.": ["Die Anzahl neuer verborgener Treffer ist nicht verfügbar.", "Le nombre d’offres récentes masquées est indisponible.", "Il numero di offerte recenti nascoste non è disponibile.", "El número de coincidencias recientes ocultas no está disponible."],
  "No recent hidden matches confirmed yet.": ["Noch keine neuen verborgenen Treffer bestätigt.", "Aucune offre récente masquée confirmée pour le moment.", "Per ora nessuna offerta recente nascosta confermata.", "Aún no se han confirmado coincidencias recientes ocultas."],
  "{count} positions still awaiting requirement checks.": [
    "{count} Stellen warten noch auf die Anforderungsprüfung.",
    "{count} postes attendent encore la vérification des critères.",
    "{count} posizioni attendono ancora la verifica dei requisiti.",
    "En {count} ofertas falta comprobar los requisitos."
  ],
  "{count} checks failed. These positions are not included.": [
    "{count} Prüfungen fehlgeschlagen. Diese Stellen sind nicht enthalten.",
    "{count} vérifications ont échoué. Ces postes ne sont pas inclus.",
    "{count} verifiche non riuscite. Queste posizioni non sono incluse.",
    "{count} comprobaciones fallidas. Estas ofertas no se incluyen."
  ],
  "{count} positions lack enough evidence to confirm a match.": [
    "Bei {count} Stellen fehlen Belege, um eine Übereinstimmung zu bestätigen.",
    "Pour {count} postes, les preuves ne suffisent pas à confirmer la correspondance.",
    "Per {count} posizioni mancano elementi sufficienti per confermare la corrispondenza.",
    "En {count} ofertas falta información para confirmar la coincidencia."
  ],
  "First observed {date}": [
    "Erstmals gesehen: {date}",
    "Repérée le {date}",
    "Prima rilevazione: {date}",
    "Primera detección: {date}"
  ],
  "The company catalogue is unavailable until the service reconnects.": [
    "Der Unternehmenskatalog ist bis zur Wiederverbindung nicht verfügbar.",
    "Le catalogue d’entreprises est indisponible jusqu’à la reconnexion du service.",
    "Il catalogo delle aziende non è disponibile finché il servizio non si riconnette.",
    "El catálogo de empresas no está disponible hasta que se reconecte el servicio."
  ],
  "Sources:": [
    "Quellen:",
    "Sources :",
    "Fonti:",
    "Fuentes:"
  ],
  "Sign in to request a company. Your lead stays here.": [
    "Melde dich an, um ein Unternehmen anzufragen. Dein Hinweis bleibt hier.",
    "Connectez-vous pour demander une entreprise. Votre piste reste ici.",
    "Accedi per richiedere un’azienda. La tua segnalazione resta qui.",
    "Inicia sesión para solicitar una empresa. Tu pista se queda aquí."
  ],
  "Which company did you mean?": [
    "Welches Unternehmen meinst du?",
    "De quelle entreprise s’agit-il ?",
    "Quale azienda intendevi?",
    "¿A qué empresa te refieres?"
  ],
  "Company research has reached today’s limit. Try again after {time}.": [
    "Die Unternehmensrecherche hat ihr Tageslimit erreicht. Versuche es nach {time} Uhr erneut.",
    "L’identification de nouvelles entreprises a atteint sa limite du jour. Réessayez après {time}.",
    "L’identificazione di nuove aziende ha raggiunto il limite di oggi. Riprova dopo le ore {time}.",
    "La identificación de empresas nuevas ha alcanzado el límite de hoy. Disponible de nuevo: {time}."
  ],
  "Today’s free company requests are used up. They are back at {time}.": [
    "Die kostenlosen Unternehmensanfragen für heute sind aufgebraucht. Ab {time} Uhr gibt es wieder welche.",
    "Les demandes d’ajout d’entreprise gratuites du jour sont épuisées. De nouvelles demandes seront possibles à partir de {time}.",
    "Le richieste gratuite di aziende per oggi sono esaurite. Tornano disponibili alle ore {time}.",
    "Las solicitudes gratuitas de empresas de hoy se han agotado. Disponibles de nuevo: {time}."
  ],
  "Free company requests have reached their limit for the last 32 days. Try again later.": [
    "Die kostenlosen Unternehmensanfragen haben ihr Limit für die letzten 32 Tage erreicht. Versuche es später erneut.",
    "Les demandes d’ajout d’entreprise gratuites ont atteint leur limite pour les 32 derniers jours. Réessayez plus tard.",
    "Le richieste gratuite di aziende hanno raggiunto il limite per gli ultimi 32 giorni. Riprova più tardi.",
    "Las solicitudes gratuitas de empresas han alcanzado el límite de los últimos 32 días. Vuelve a intentarlo más tarde."
  ],
  "Company research has reached Justup’s limit for the last 32 days. Try again in a few days; room returns each day at 00:00 UTC.": [
    "Die Unternehmensrecherche hat das Limit von Justup für die letzten 32 Tage erreicht. Versuche es in ein paar Tagen erneut; jeden Tag um 00:00 UTC wird wieder Spielraum frei.",
    "L’identification de nouvelles entreprises a atteint la limite de Justup pour les 32 derniers jours. Réessayez dans quelques jours ; de la marge se libère chaque jour à 00 h 00 UTC.",
    "L’identificazione di nuove aziende ha raggiunto il limite di Justup per gli ultimi 32 giorni. Riprova tra qualche giorno: ogni giorno alle 00:00 UTC si libera nuovo margine.",
    "La identificación de empresas nuevas ha alcanzado el límite de Justup para los últimos 32 días. Vuelve a intentarlo en unos días; cada día a las 00:00 UTC se libera margen."
  ],
  "We couldn’t confirm the company on this website. Check the address or try the company’s full name.": [
    "Wir konnten das Unternehmen auf dieser Website nicht bestätigen. Prüfe die Adresse oder versuche es mit dem vollständigen Namen des Unternehmens.",
    "Nous n’avons pas pu confirmer l’entreprise sur ce site. Vérifiez l’adresse ou essayez le nom complet de l’entreprise.",
    "Non siamo riusciti a confermare l’azienda su questo sito. Controlla l’indirizzo o prova con il nome completo dell’azienda.",
    "No pudimos confirmar la empresa en esta web. Comprueba la dirección o prueba con el nombre completo de la empresa."
  ],
  "We couldn’t confidently identify this company. Try its website or full name.": [
    "Wir konnten dieses Unternehmen nicht eindeutig identifizieren. Versuche es mit seiner Website oder dem vollständigen Namen.",
    "Nous n’avons pas pu identifier cette entreprise avec certitude. Essayez son site ou son nom complet.",
    "Non siamo riusciti a identificare l’azienda con certezza. Prova il sito o il nome completo.",
    "No pudimos identificar esta empresa con seguridad. Prueba con su web o nombre completo."
  ],
  "Monitoring": [
    "Wird überwacht",
    "Suivi actif",
    "In monitoraggio",
    "En monitorización"
  ],
  "Your company requests": ["Deine Unternehmensanfragen", "Vos demandes d’ajout d’entreprise", "Le tue richieste di aziende", "Tus solicitudes de empresas"],
  "Delete request": ["Anfrage löschen", "Supprimer la demande", "Elimina la richiesta", "Eliminar solicitud"],
  "Delete request: {company}": ["Anfrage löschen: {company}", "Supprimer la demande : {company}", "Elimina la richiesta: {company}", "Eliminar solicitud: {company}"],
  "Delete this request?": ["Diese Anfrage löschen?", "Supprimer cette demande ?", "Eliminare questa richiesta?", "¿Eliminar esta solicitud?"],
  "Keep request": ["Anfrage behalten", "Conserver la demande", "Mantieni la richiesta", "Mantener solicitud"],
  "Your request has been deleted.": ["Deine Anfrage wurde gelöscht.", "Votre demande a été supprimée.", "La tua richiesta è stata eliminata.", "Tu solicitud se ha eliminado."],
  "Your request for {company} will be deleted. The company stays in the catalogue. If you follow it, you still will.": ["Deine Anfrage zu {company} wird gelöscht. Das Unternehmen bleibt im Katalog. Wenn du ihm folgst, bleibt das so.", "Votre demande concernant {company} sera supprimée. L’entreprise reste dans le catalogue. Si vous la suivez, vous continuerez à la suivre.", "La tua richiesta per {company} verrà eliminata. L’azienda resta nel catalogo. Se la segui, continuerai a seguirla.", "Se eliminará tu solicitud de {company}. La empresa permanece en el catálogo. Si la sigues, eso no cambia."],
  "This request for {company} will be deleted. Your other request for it stays.": ["Diese Anfrage zu {company} wird gelöscht. Deine andere Anfrage dazu bleibt.", "Cette demande concernant {company} sera supprimée. Votre autre demande est conservée.", "Questa richiesta per {company} verrà eliminata. L’altra tua richiesta resta.", "Se eliminará esta solicitud de {company}. Tu otra solicitud se mantiene."],
  "This request for {company} will be deleted. Your other requests for it stay.": ["Diese Anfrage zu {company} wird gelöscht. Deine anderen Anfragen dazu bleiben.", "Cette demande concernant {company} sera supprimée. Vos autres demandes sont conservées.", "Questa richiesta per {company} verrà eliminata. Le altre tue richieste restano.", "Se eliminará esta solicitud de {company}. Tus otras solicitudes se mantienen."],
  "Your request for {company} will be deleted. We’re still adding the company, so you’ll no longer see or follow it.": ["Deine Anfrage zu {company} wird gelöscht. Wir nehmen das Unternehmen noch auf, daher siehst du es danach nicht mehr und folgst ihm nicht mehr.", "Votre demande concernant {company} sera supprimée. Nous sommes encore en train d’ajouter l’entreprise : vous ne la verrez plus et ne la suivrez plus.", "La tua richiesta per {company} verrà eliminata. Stiamo ancora aggiungendo l’azienda, quindi non la vedrai e non la seguirai più.", "Se eliminará tu solicitud de {company}. Todavía estamos añadiendo la empresa, así que ya no la verás ni la seguirás."],
  "Refresh company requests": ["Unternehmensanfragen aktualisieren", "Actualiser les demandes d’ajout", "Aggiorna le richieste di aziende", "Actualizar solicitudes de empresas"],
  "Listings updated {time}": ["Stellenanzeigen aktualisiert: {time}", "Offres mises à jour : {time}", "Annunci aggiornati: {time}", "Ofertas actualizadas: {time}"],
  "In the company catalogue": ["Im Unternehmenskatalog", "Dans le catalogue des entreprises", "Nel catalogo delle aziende", "En el catálogo de empresas"],
  "Monitoring confirmed": ["Überwachung bestätigt", "Suivi confirmé", "Monitoraggio confermato", "Monitorización confirmada"],
  "Monitoring setup pending": ["Einrichtung der Überwachung ausstehend", "Configuration du suivi en attente", "Monitoraggio in attesa", "Monitorización pendiente"],
  "Setting up monitoring": ["Überwachung wird eingerichtet", "Configuration du suivi en cours", "Avvio del monitoraggio", "Preparando la monitorización"],
  "Monitoring evidence unavailable": ["Überwachung derzeit nicht bestätigt", "Suivi actuellement non confirmé", "Monitoraggio attualmente non confermato", "Monitorización sin confirmar por ahora"],
  "View positions": ["Stellen ansehen", "Voir les offres", "Vedi le posizioni", "Ver las ofertas"],
  "More positions": ["Weitere Stellen", "Plus d’offres", "Altre posizioni", "Más ofertas"],
  "No positions in the last 14 days.": ["Keine Stellen aus den letzten 14 Tagen.", "Aucune offre sur les 14 derniers jours.", "Nessuna posizione negli ultimi 14 giorni.", "No hay ofertas de los últimos 14 días."],
  "No positions first seen 2–14 days ago.": ["Keine Stellen, die wir vor 2–14 Tagen erfasst haben.", "Aucune offre repérée il y a 2 à 14 jours.", "Nessuna posizione rilevata 2–14 giorni fa.", "No hay ofertas detectadas hace 2–14 días."],
  "Positions are temporarily unavailable.": ["Stellen sind vorübergehend nicht verfügbar.", "Les offres sont momentanément indisponibles.", "Le posizioni non sono disponibili al momento.", "Las ofertas no están disponibles temporalmente."],
  "Coverage not reported": [
    "Abdeckung nicht gemeldet",
    "Couverture non indiquée",
    "Copertura non segnalata",
    "Cobertura no indicada"
  ],
  "Not reported": [
    "Nicht gemeldet",
    "Non indiqué",
    "Non segnalato",
    "No indicado"
  ],
  "This page could not load.": [
    "Diese Seite konnte nicht geladen werden.",
    "Cette page n’a pas pu se charger.",
    "Impossibile caricare questa pagina.",
    "No se pudo cargar esta página."
  ],
  "Your saved data remains with the service.": [
    "Deine Daten bleiben gespeichert.",
    "Vos données restent enregistrées.",
    "I tuoi dati salvati restano nel servizio.",
    "Tus datos guardados permanecen en el servicio."
  ],
  "Justup was updated while this page was open, so please reload it.": [
    "Justup wurde aktualisiert, während diese Seite offen war. Bitte lade sie neu.",
    "Justup a été mis à jour pendant que cette page était ouverte, veuillez la recharger.",
    "Justup è stato aggiornato mentre questa pagina era aperta: ricaricala, per favore.",
    "Justup se ha actualizado mientras esta página estaba abierta. Recárgala, por favor."
  ],
  "Justup was updated while this page was open.": [
    "Justup wurde aktualisiert, während diese Seite offen war.",
    "Justup a été mis à jour pendant que cette page était ouverte.",
    "Justup è stato aggiornato mentre questa pagina era aperta.",
    "Justup se ha actualizado mientras esta página estaba abierta."
  ],
  "The text below may not be saved. Copy it before you reload.": [
    "Der Text unten ist vielleicht nicht gespeichert. Kopiere ihn, bevor du neu lädst.",
    "Le texte ci-dessous n’est peut-être pas enregistré. Copiez-le avant de recharger la page.",
    "Il testo qui sotto potrebbe non essere salvato. Copialo prima di ricaricare la pagina.",
    "Puede que el texto de abajo no esté guardado. Cópialo antes de recargar la página."
  ],
  "Text or choices that are not saved may be lost when you reload.": [
    "Nicht gespeicherte Texte oder Auswahlen können beim Neuladen verloren gehen.",
    "Les textes ou choix non enregistrés peuvent être perdus au rechargement.",
    "Testi o scelte non salvati potrebbero andare persi ricaricando la pagina.",
    "Al recargar pueden perderse textos u opciones sin guardar."
  ],
  "Your unsaved text": ["Dein nicht gespeicherter Text", "Votre texte non enregistré", "Il tuo testo non salvato", "Tu texto sin guardar"],
  "Reload": ["Neu laden", "Recharger", "Ricarica", "Recargar"],
  "Reload Justup": [
    "Justup neu laden",
    "Recharger Justup",
    "Ricarica Justup",
    "Recargar Justup"
  ],
  "Up to {amount}": [
    "Bis {amount}",
    "Jusqu’à {amount}",
    "Fino a {amount}",
    "Hasta {amount}"
  ],
  "From {amount}": [
    "Ab {amount}",
    "À partir de {amount}",
    "Da {amount}",
    "Desde {amount}"
  ],
  "year": [
    "Jahr",
    "an",
    "anno",
    "año"
  ],
  "month": [
    "Monat",
    "mois",
    "mese",
    "mes"
  ],
  "week": [
    "Woche",
    "semaine",
    "settimana",
    "semana"
  ],
  "day": [
    "Tag",
    "jour",
    "giorno",
    "día"
  ],
  "hour": [
    "Stunde",
    "heure",
    "ora",
    "hora"
  ],
  "Remote": [
    "Remote",
    "À distance",
    "Da remoto",
    "Remoto"
  ],
  "Hybrid": [
    "Hybrid",
    "Hybride",
    "Ibrido",
    "Híbrido"
  ],
  "On-site": [
    "Vor Ort",
    "Sur site",
    "In sede",
    "Presencial"
  ],
  "Full time": [
    "Vollzeit",
    "Temps plein",
    "Tempo pieno",
    "Jornada completa"
  ],
  "Part time": [
    "Teilzeit",
    "Temps partiel",
    "Tempo parziale",
    "Jornada parcial"
  ],
  "Contract": [
    "Auf Vertragsbasis",
    "Contractuel",
    "A contratto",
    "Por contrato"
  ],
  "Internship": [
    "Praktikum",
    "Stage",
    "Tirocinio",
    "Prácticas"
  ],
  "Temporary": [
    "Befristet",
    "Temporaire",
    "Temporaneo",
    "Temporal"
  ],
  "Full or part time": [
    "Voll- oder Teilzeit",
    "Temps plein ou partiel",
    "Tempo pieno o parziale",
    "Jornada completa o parcial"
  ],
  "Volunteer": [
    "Ehrenamt",
    "Bénévolat",
    "Volontariato",
    "Voluntariado"
  ],
  "No sponsored listings.": [
    "Keine gesponserten Stellen.",
    "Aucune annonce sponsorisée.",
    "Nessuna offerta sponsorizzata.",
    "Sin ofertas patrocinadas."
  ],
  "Employers can’t pay to move a job up. Matching results are always ordered newest first.": [
    "Arbeitgeber können keine bessere Platzierung kaufen. Bei passenden Stellen stehen die neuesten immer oben.",
    "Les employeurs ne peuvent pas payer pour remonter une offre. Les résultats correspondants sont toujours classés du plus récent au plus ancien.",
    "I datori di lavoro non possono pagare per far salire un’offerta. Le offerte corrispondenti sono sempre ordinate dalla più recente.",
    "Las empresas no pueden pagar para que una oferta aparezca antes. Los resultados siempre se ordenan del más reciente al más antiguo."
  ],
  "Last 14 days. Always.": [
    "Letzte 14 Tage. Immer.",
    "Les 14 derniers jours. Toujours.",
    "Ultimi 14 giorni. Sempre.",
    "Últimos 14 días. Siempre."
  ],
  "Each job shows when we first found it. After 14 days, it leaves the site. New matches arrive as we find them.": [
    "Jede Stelle zeigt, wann wir sie zuerst gefunden haben. Nach 14 Tagen verschwindet sie von der Website. Neue Treffer erscheinen, sobald wir sie finden.",
    "Chaque offre indique quand nous l’avons trouvée pour la première fois. Après 14 jours, elle quitte le site. Les nouvelles offres arrivent dès leur découverte.",
    "Ogni offerta mostra quando l’abbiamo trovata per la prima volta. Dopo 14 giorni lascia il sito. Le nuove offerte arrivano appena le troviamo.",
    "Cada oferta muestra cuándo la encontramos por primera vez. Tras 14 días sale de la web. Las nuevas coincidencias aparecen cuando las encontramos."
  ],
  "See what we monitor.": [
    "Sieh, was wir überwachen.",
    "Découvrez les entreprises que nous suivons.",
    "Scopri cosa monitoriamo.",
    "Consulta qué monitorizamos."
  ],
  "See which companies we monitor and open their hiring reports. Request any company we’re missing.": [
    "Sieh, welche Unternehmen wir überwachen, und öffne ihre Stellenberichte. Frage fehlende Unternehmen an.",
    "Consultez les entreprises que nous suivons et ouvrez leurs rapports de recrutement. Demandez les entreprises manquantes.",
    "Scopri quali aziende monitoriamo e apri i loro rapporti sulle offerte. Richiedi quelle che mancano.",
    "Consulta las empresas que monitorizamos y abre sus informes de empleo. Solicita las que falten."
  ],
  "No agencies. No reposts.": [
    "Keine Agenturen. Keine Reposts.",
    "Ni agences ni republications.",
    "Niente agenzie né ripubblicazioni.",
    "Sin agencias ni republicaciones."
  ],
  "Jobs come from employers’ own career pages. No recruitment agency listings or reposts from job aggregators or social media.": [
    "Die Stellen stammen von den eigenen Karriereseiten der Arbeitgeber. Keine Personalagenturen und keine Reposts von Jobportalen oder sozialen Medien.",
    "Les offres proviennent des pages carrière des employeurs. Aucune agence de recrutement ni republication issue d’agrégateurs ou de réseaux sociaux.",
    "Le offerte provengono dalle pagine carriere dei datori di lavoro. Nessuna agenzia di selezione né ripubblicazione da aggregatori o social media.",
    "Las ofertas proceden de las páginas de empleo de las empresas. Sin agencias de selección ni republicaciones de agregadores o redes sociales."
  ],
  "THE HIRING REPORT": ["DER STELLENBERICHT", "LE RAPPORT DE RECRUTEMENT", "IL RAPPORTO SULLE OFFERTE", "EL INFORME DE EMPLEO"],
  "Company file": ["Unternehmensakte", "Dossier entreprise", "Scheda azienda", "Ficha de empresa"],
  "On record since": ["Erfasst seit", "Suivi depuis le", "Dati disponibili da:", "Con datos desde"],
  "No report yet": ["Noch kein Bericht", "Pas encore de rapport", "Ancora nessun rapporto", "Aún sin informe"],
  "No report yet.": ["Noch kein Bericht.", "Pas encore de rapport.", "Ancora nessun rapporto.", "Aún sin informe."],
  "See positions": ["Stellen ansehen", "Voir les offres", "Vedi le posizioni", "Ver ofertas"],
  "NEW LISTINGS / LAST 7 DAYS": ["NEUE STELLEN / LETZTE 7 TAGE", "NOUVELLES OFFRES / 7 DERNIERS JOURS", "NUOVI ANNUNCI / ULTIMI 7 GIORNI", "NUEVAS OFERTAS / ÚLTIMOS 7 DÍAS"],
  "vs previous 7 days": ["ggü. den 7 Tagen davor", "par rapport aux 7 jours précédents", "rispetto ai 7 giorni precedenti", "frente a los 7 días anteriores"],
  "Comparison paused": ["Vergleich pausiert", "Comparaison suspendue", "Confronto sospeso", "Comparación en pausa"],
  "No previous-week baseline": ["Noch keine Vorwochenbasis", "Pas encore de semaine de référence", "Nessuna settimana precedente di riferimento", "Sin semana anterior de referencia"],
  "Updates delayed": ["Aktualisierung verzögert", "Mises à jour retardées", "Aggiornamenti in ritardo", "Actualizaciones retrasadas"],
  "New at the source.": ["Neu an der Quelle.", "Du nouveau à la source.", "Novità alla fonte.", "Nuevas en la fuente."],
  "History range": ["Zeitraum", "Période affichée", "Periodo storico", "Periodo histórico"],
  "new / 7 days": ["neu / 7 Tage", "nouvelles / 7 jours", "nuovi / 7 giorni", "nuevas / 7 días"],
  "Line: 7-day listing volume": ["Linie: Stellen der letzten 7 Tage", "Courbe : volume sur 7 jours", "Linea: annunci degli ultimi 7 giorni", "Línea: volumen de ofertas en 7 días"],
  "Bars: new listings per day": ["Balken: neue Stellen pro Tag", "Barres : nouvelles offres par jour", "Barre: nuovi annunci al giorno", "Barras: nuevas ofertas por día"],
  "Before we started watching": ["Vor Beginn der Erfassung", "Avant le début du suivi", "Prima dell’inizio del monitoraggio", "Antes de la monitorización"],
  "No coverage": ["Keine Erfassung", "Aucun suivi", "Nessuna copertura", "Sin cobertura"],
  "New listing history. Use arrow keys to inspect dates.": ["Verlauf neuer Stellen. Pfeiltasten zeigen einzelne Tage.", "Historique des offres. Utilisez les flèches pour consulter les dates.", "Storico dei nuovi annunci. Usa le frecce per esaminare le date.", "Historial de ofertas. Usa las flechas para explorar fechas."],
  "New listings per week": ["Neue Stellen pro Woche", "Nouvelles offres par semaine", "Nuovi annunci per settimana", "Nuevas ofertas por semana"],
  "Week": ["Woche", "Semaine", "Settimana", "Semana"],
  "New listings": ["Neue Stellen", "Nouvelles offres", "Nuovi annunci", "Nuevas ofertas"],
  "Listing snapshot": ["Stellenübersicht", "Aperçu des offres", "Panoramica degli annunci", "Resumen de ofertas"],
  "LAST 14 DAYS": ["LETZTE 14 TAGE", "14 DERNIERS JOURS", "ULTIMI 14 GIORNI", "ÚLTIMOS 14 DÍAS"],
  "new listing observed": ["neu erfasste Stelle", "nouvelle offre détectée", "nuovo annuncio rilevato", "nueva oferta detectada"],
  "new listings observed": ["neu erfasste Stellen", "nouvelles offres détectées", "nuovi annunci rilevati", "nuevas ofertas detectadas"],
  "SALARY DISCLOSURE": ["GEHALTSANGABEN", "SALAIRES PUBLIÉS", "STIPENDI PUBBLICATI", "SALARIOS PUBLICADOS"],
  "listing reports pay": ["Stelle mit Gehaltsangabe", "offre avec salaire indiqué", "annuncio con stipendio", "oferta con salario"],
  "listings report pay": ["Stellen mit Gehaltsangabe", "offres avec salaire indiqué", "annunci con stipendio", "ofertas con salario"],
  "No recent data": ["Keine aktuellen Daten", "Pas de données récentes", "Nessun dato recente", "Sin datos recientes"],
  "Fewer than {minimum} recent listings.": ["Weniger als {minimum} aktuelle Stellen.", "Moins de {minimum} offres récentes.", "Meno di {minimum} annunci recenti.", "Menos de {minimum} ofertas recientes."],
  "Fewer than {minimum} recent listings. Full access shows this breakdown.": ["Weniger als {minimum} aktuelle Stellen. Mit vollem Zugang siehst du diese Aufschlüsselung.", "Moins de {minimum} offres récentes. L’accès complet affiche cette répartition.", "Meno di {minimum} annunci recenti. L’accesso completo mostra questa ripartizione.", "Menos de {minimum} ofertas recientes. El acceso completo muestra este desglose."],
  "REMOTE ROLES": ["REMOTE-STELLEN", "POSTES À DISTANCE", "POSIZIONI DA REMOTO", "PUESTOS EN REMOTO"],
  "of recent listings": ["der aktuellen Stellen", "des offres récentes", "degli annunci recenti", "de las ofertas recientes"],
  "HIRING IN": ["STELLEN IN", "POSTES DANS", "OFFERTE IN", "OFERTAS EN"],
  "country in job listings": ["Land in Stellenanzeigen", "pays dans les offres", "paese negli annunci", "país en las ofertas"],
  "countries in job listings": ["Ländern in Stellenanzeigen", "pays dans les offres", "paesi negli annunci", "países en las ofertas"],
  "THE ROLE MIX": ["DIE BERUFSFELDER", "LES MÉTIERS", "I RUOLI", "LOS PERFILES"],
  "First seen 2–14 days ago": ["Vor 2–14 Tagen erfasst", "Repérées il y a 2 à 14 jours", "Rilevati 2–14 giorni fa", "Detectadas hace 2–14 días"],
  "Where the demand is.": ["Was gefragt ist.", "Où se trouve la demande.", "Dove c’è domanda.", "Dónde está la demanda."],
  "Software Engineering": ["Softwareentwicklung", "Génie logiciel", "Ingegneria del software", "Ingeniería de software"],
  "Data & AI": ["Daten & KI", "Données et IA", "Dati e IA", "Datos e IA"],
  "Infrastructure & Security": ["Infrastruktur & Sicherheit", "Infrastructure et sécurité", "Infrastruttura e sicurezza", "Infraestructura y seguridad"],
  "Product & Design": ["Produkt & Design", "Produit et design", "Prodotto e design", "Producto y diseño"],
  "Management & Consulting": ["Management & Beratung", "Management et conseil", "Management e consulenza", "Gestión y consultoría"],
  "Sales & Customer": ["Vertrieb & Kunden", "Ventes et clients", "Vendite e clienti", "Ventas y clientes"],
  "Corporate Functions": ["Unternehmensfunktionen", "Fonctions d’entreprise", "Funzioni aziendali", "Funciones corporativas"],
  "Operations & Facilities": ["Betrieb & Gebäudemanagement", "Opérations et installations", "Operatività e servizi generali", "Operaciones e instalaciones"],
  "Healthcare": ["Gesundheitswesen", "Santé", "Sanità", "Sanidad"],
  "EXPERIENCE MIX": ["ERFAHRUNGSSTUFEN", "NIVEAUX D’EXPÉRIENCE", "LIVELLI DI ESPERIENZA", "NIVELES DE EXPERIENCIA"],
  "REPORTED SALARIES": ["VERÖFFENTLICHTE GEHÄLTER", "SALAIRES ANNONCÉS", "STIPENDI DICHIARATI", "SALARIOS DECLARADOS"],
  "Annual pay ranges": ["Jährliche Gehaltsspannen", "Fourchettes salariales annuelles", "Fasce retributive annue", "Rangos salariales anuales"],
  "The pay on paper.": ["Gehälter auf dem Papier.", "Les salaires sur le papier.", "Gli stipendi, nero su bianco.", "Los salarios, por escrito."],
  "Salary currency": ["Gehaltswährung", "Devise salariale", "Valuta dello stipendio", "Moneda salarial"],
  "salary disclosure": ["Gehaltsangabe", "salaire publié", "stipendio pubblicato", "salario publicado"],
  "salary disclosures": ["Gehaltsangaben", "salaires publiés", "stipendi pubblicati", "salarios publicados"],
  "Published ranges only. No estimates.": ["Nur veröffentlichte Spannen. Keine Schätzungen.", "Fourchettes publiées uniquement. Aucune estimation.", "Solo fasce pubblicate. Nessuna stima.", "Solo rangos publicados. Sin estimaciones."],
  "No reported salary ranges yet.": ["Noch keine Gehaltsspannen veröffentlicht.", "Aucune fourchette salariale publiée.", "Ancora nessuna fascia retributiva pubblicata.", "Aún no hay rangos salariales publicados."],
  "THE HIRING FOOTPRINT": ["WO STELLEN ENTSTEHEN", "LA GÉOGRAPHIE DES OFFRES", "LA GEOGRAFIA DELLE OFFERTE", "EL MAPA DE LAS OFERTAS"],
  "Where the roles are.": ["Wo die Stellen sind.", "Où sont les postes.", "Dove sono le posizioni.", "Dónde están los puestos."],
  "FROM THE LISTINGS": ["AUS DEN ANZEIGEN", "DANS LES ANNONCES", "DAGLI ANNUNCI", "DE LAS OFERTAS"],
  "Worth a closer look.": ["Einen Blick wert.", "À regarder de plus près.", "Da guardare da vicino.", "Merece una mirada."],
  "Workplace mix": ["Arbeitsmodelle", "Modes de travail", "Modalità di lavoro", "Modalidades de trabajo"],
  "Skills in demand": ["Gefragte Fähigkeiten", "Compétences recherchées", "Competenze richieste", "Habilidades demandadas"],
  "Based on observed job listings.": ["Auf Basis beobachteter Stellenanzeigen.", "D’après les offres observées.", "In base agli annunci osservati.", "Según las ofertas observadas."],
  "ON THE RECORD": ["OFFEN DOKUMENTIERT", "EN TOUTE TRANSPARENCE", "NERO SU BIANCO", "A LA VISTA"],
  "Check the sources.": ["Prüfe die Quellen.", "Vérifiez les sources.", "Verifica le fonti.", "Consulta las fuentes."],
  "Every figure starts with a company career page.": ["Jede Zahl beginnt auf einer Unternehmens-Karriereseite.", "Chaque chiffre vient d’une page carrière d’entreprise.", "Ogni cifra nasce da una pagina carriere aziendale.", "Cada cifra nace en una página de empleo de la empresa."],
  "There is no report for this company yet.": ["Für dieses Unternehmen gibt es noch keinen Bericht.", "Il n’y a pas encore de rapport pour cette entreprise.", "Non c’è ancora un rapporto per questa azienda.", "Aún no hay un informe de esta empresa."],
  "Updates are delayed. Figures return when listings are up to date again.": ["Aktualisierungen sind verzögert. Die Zahlen erscheinen wieder, sobald die Stellenanzeigen aktuell sind.", "Mises à jour retardées. Les chiffres reviendront quand les offres seront de nouveau à jour.", "Gli aggiornamenti sono in ritardo. I dati tornano quando gli annunci sono di nuovo aggiornati.", "Actualizaciones retrasadas. Los datos volverán cuando las ofertas estén de nuevo al día."],
  "Missing a company?": ["Fehlt ein Unternehmen?", "Une entreprise manque ?", "Manca un’azienda?", "¿Falta una empresa?"],
  "Career pages": ["Karriereseiten", "Pages carrière", "Pagine carriere", "Páginas de empleo"],
  "Not checked yet": ["Noch nicht geprüft", "Pas encore vérifiée", "Non ancora verificata", "Aún sin comprobar"],
  "ON OUR RADAR": ["AUF UNSEREM RADAR", "SUR NOTRE RADAR", "SUL NOSTRO RADAR", "EN NUESTRO RADAR"],
  "Its hiring history starts when we begin checking the career pages.": ["Der Verlauf beginnt mit der Prüfung der Karriereseiten.", "L’historique commence avec le suivi des pages carrière.", "Lo storico delle offerte inizia quando cominciamo a controllare le pagine carriere.", "El historial empezará cuando monitoricemos sus páginas de empleo."],
  "Every company we monitor. On the record.": ["Alle Unternehmen, die wir überwachen. Offen dokumentiert.", "Toutes les entreprises que nous suivons. En toute transparence.", "Tutte le aziende che monitoriamo. Nero su bianco.", "Todas las empresas que monitorizamos. A la vista."],
  "monitoring": ["überwacht", "Suivi actif", "in monitoraggio", "en monitorización"],
  "Company filters": ["Unternehmensfilter", "Filtres des entreprises", "Filtri aziende", "Filtros de empresas"],
  "Followed": ["Folge ich", "Suivies", "Seguite", "Seguidas"],
  "Requested": ["Angefragt", "Demandées", "Richieste", "Solicitadas"],
  "{count} company": ["{count} Unternehmen", "{count} entreprise", "{count} azienda", "{count} empresa"],
  "{count} companies": ["{count} Unternehmen", "{count} entreprises", "{count} aziende", "{count} empresas"],
  "Company career pages": ["Karriereseiten der Unternehmen", "Pages carrière des entreprises", "Pagine carriere delle aziende", "Páginas de empleo de empresas"],
  "Already in our catalogue": ["Bereits in unserem Katalog", "Déjà dans notre catalogue", "Già nel nostro catalogo", "Ya está en el catálogo"],
  "Company found": ["Unternehmen gefunden", "Entreprise trouvée", "Azienda trovata", "Empresa encontrada"],
  "Find company": ["Unternehmen finden", "Trouver l’entreprise", "Trova l’azienda", "Buscar empresa"],
  "Finding the company…": ["Unternehmen wird gesucht…", "Recherche de l’entreprise…", "Ricerca dell’azienda…", "Buscando la empresa…"],
  "We review requests one by one.": ["Wir prüfen Anfragen einzeln.", "Nous examinons les demandes une par une.", "Esaminiamo le richieste una alla volta.", "Tramitamos las solicitudes una a una."],
  "Jobs will appear once we start checking the company’s career page.": ["Stellen erscheinen, sobald wir die Karriereseite des Unternehmens prüfen.", "Les offres apparaîtront dès que nous vérifierons la page carrière de l’entreprise.", "Le offerte appariranno quando inizieremo a controllare la pagina carriere dell’azienda.", "Las ofertas aparecerán cuando empecemos a monitorizar la página de empleo de la empresa."],
  "Enter the company’s official website, with https://. Links to application portals don’t work here.": ["Gib die offizielle Website des Unternehmens mit https:// ein. Links zu Bewerbungsportalen funktionieren hier nicht.", "Indiquez le site officiel de l’entreprise, avec https://. Les liens vers des portails de candidature ne fonctionnent pas ici.", "Inserisci il sito ufficiale dell’azienda, con https://. I link a portali di candidatura non funzionano qui.", "Escribe la web oficial de la empresa, con https://. No sirven los enlaces a portales de candidaturas."],
  "These links lead to different websites. Which one is the company’s official website?": ["Diese Links führen zu verschiedenen Websites. Welche ist die offizielle Website des Unternehmens?", "Ces liens mènent à des sites différents. Lequel est le site officiel de l’entreprise ?", "Questi link portano a siti diversi. Qual è il sito ufficiale dell’azienda?", "Estos enlaces llevan a webs distintas. ¿Cuál es la web oficial de la empresa?"],
  "Company research is temporarily unavailable.": ["Die Unternehmensrecherche ist vorübergehend nicht verfügbar.", "L’identification de nouvelles entreprises est momentanément indisponible.", "L’identificazione di nuove aziende non è al momento disponibile.", "La identificación de empresas nuevas no está disponible en este momento."],
  "Company research has reached its spending limit.": ["Die Unternehmensrecherche hat ihr Limit erreicht.", "L’identification de nouvelles entreprises a atteint sa limite.", "L’identificazione di nuove aziende ha raggiunto il suo limite.", "La identificación de empresas nuevas ha alcanzado su límite."],
  "The request limit has been reached.": ["Das Limit für Anfragen ist erreicht.", "La limite de demandes est atteinte.", "Il limite di richieste è stato raggiunto.", "Se ha alcanzado el límite de solicitudes."],
  "This company was already confirmed.": ["Dieses Unternehmen wurde bereits bestätigt.", "Cette entreprise a déjà été confirmée.", "Questa azienda è già stata confermata.", "Esta empresa ya se ha confirmado."],
  "Waiting for the connection. Your text is kept.": ["Warten auf die Verbindung. Deine Angaben bleiben erhalten.", "En attente de la connexion. Votre saisie est conservée.", "In attesa della connessione. I dati inseriti restano.", "Esperando la conexión. Lo que has escrito se conserva."],
  "Name or website": ["Name oder Website", "Nom ou site web", "Nome o sito web", "Nombre o web"],
  "On the list.": ["Auf der Liste.", "Sur la liste.", "In lista.", "En la lista."],
  "Plus members get priority.": ["Plus-Mitglieder haben Vorrang.", "Les membres Plus sont prioritaires.", "I membri Plus hanno la priorità.", "Los miembros Plus tienen prioridad."],
  "See company coverage ↗": ["Abdeckung ansehen ↗", "Voir la couverture ↗", "Vedi la copertura ↗", "Ver cobertura ↗"],
  "See the company ↗": ["Unternehmen ansehen ↗", "Voir l’entreprise ↗", "Vedi l’azienda ↗", "Ver la empresa ↗"],
  "Track your request": ["Anfrage verfolgen", "Suivre votre demande", "Segui la tua richiesta", "Seguir tu solicitud"],
  "We add it": ["Wir nehmen es auf", "Nous l’ajoutons", "La aggiungiamo", "La añadimos"],
  "We’ll find the company first. You confirm it before we add it.": ["Wir finden zuerst das Unternehmen. Du bestätigst es, bevor wir es aufnehmen.", "Nous trouvons d’abord l’entreprise. Vous confirmez son identité avant l’ajout.", "Prima troviamo l’azienda. La confermi tu prima che la aggiungiamo.", "Primero encontramos la empresa. Tú la confirmas antes de añadirla."],
  "Yes, request priority ↗": ["Ja, Priorität anfragen ↗", "Oui, demander la priorité ↗", "Sì, richiedi la priorità ↗", "Sí, solicitar prioridad ↗"],
  "Your request gets priority.": ["Deine Anfrage hat Priorität.", "Votre demande est prioritaire.", "La tua richiesta ha la priorità.", "Tu solicitud tiene prioridad."],
  "{company} is in the catalogue.": ["{company} ist im Katalog.", "{company} est au catalogue.", "{company} è nel catalogo.", "{company} está en el catálogo."],
  "{company} is being added.": ["{company} wird hinzugefügt.", "{company} est en cours d’ajout.", "{company} è in fase di aggiunta.", "{company} está en proceso de alta."],
  "For now, only people who requested this company can see it.": ["Bisher sehen dieses Unternehmen nur Personen, die es angefragt haben.", "Pour l’instant, seules les personnes qui ont demandé cette entreprise la voient.", "Per ora questa azienda è visibile solo a chi l’ha richiesta.", "Por ahora, solo ven esta empresa quienes la han solicitado."],
  "Being added": ["Wird hinzugefügt", "Ajout en cours", "In fase di aggiunta", "En proceso de alta"],
  "Jobs not available yet": ["Stellen noch nicht verfügbar", "Offres pas encore disponibles", "Offerte non ancora disponibili", "Ofertas aún no disponibles"],
  "Updates paused": ["Aktualisierungen pausiert", "Mises à jour suspendues", "Aggiornamenti in pausa", "Actualizaciones pausadas"],
  "Following": ["Folge ich", "Suivie", "Seguita", "Siguiendo"],
  "Prioritize": ["Priorisieren", "Prioriser", "Dai priorità", "Priorizar"],
  "Request priority": ["Priorität anfragen", "Demander la priorité", "Richiedi la priorità", "Solicitar prioridad"],
  "Request higher priority": ["Höhere Priorität anfragen", "Demander une priorité supérieure", "Richiedi una priorità più alta", "Solicitar mayor prioridad"],
  "Priority requested": ["Priorität angefragt", "Priorité demandée", "Priorità richiesta", "Prioridad solicitada"],
  "Request higher priority for {company}": ["Höhere Priorität für {company} anfragen", "Demander une priorité supérieure pour {company}", "Richiedi una priorità più alta per {company}", "Solicitar mayor prioridad para {company}"],
  "Priority already requested for {company}": ["Priorität für {company} bereits angefragt", "Priorité déjà demandée pour {company}", "Priorità già richiesta per {company}", "Prioridad ya solicitada para {company}"],
  "Follow companies and keep them in your edition.": ["Folge Unternehmen und behalte sie in deiner Ausgabe.", "Suivez des entreprises et retrouvez-les dans votre édition.", "Segui le aziende e tienile nella tua edizione.", "Sigue empresas y consérvalas en tu edición."],
  "Sign in to request priority for this company.": ["Melde dich an, um Priorität für dieses Unternehmen anzufragen.", "Connectez-vous pour demander la priorité pour cette entreprise.", "Accedi per chiedere la priorità per questa azienda.", "Inicia sesión para solicitar prioridad para esta empresa."],
  "Priority request": ["Anfrage mit Priorität", "Demande prioritaire", "Richiesta prioritaria", "Solicitud prioritaria"],
  "Standard request": ["Standardanfrage", "Demande standard", "Richiesta standard", "Solicitud estándar"],
  "Requested {date}": ["Angefragt am {date}", "Demandée le {date}", "Richiesta: {date}", "Solicitada el {date}"],
  "Your access does not include priority for companies.": ["Dein Zugang umfasst keine Priorität für Unternehmen.", "Votre accès ne comprend pas la priorité pour les entreprises.", "Il tuo accesso non include la priorità per le aziende.", "Tu acceso no incluye la prioridad para empresas."],
  "Plus is not on sale. Nothing was charged.": ["Plus wird nicht verkauft. Es wurde nichts abgebucht.", "Plus n’est pas en vente. Rien n’a été débité.", "Plus non è in vendita. Non è stato addebitato nulla.", "Plus no está a la venta. No se ha cobrado nada."],
  "Your companies start here.": ["Deine Unternehmen beginnen hier.", "Vos entreprises commencent ici.", "Le tue aziende iniziano qui.", "Tus empresas empiezan aquí."],
  "Follow companies to find them here.": ["Folge Unternehmen, um sie hier zu finden.", "Suivez des entreprises pour les retrouver ici.", "Segui le aziende per trovarle qui.", "Sigue empresas para encontrarlas aquí."],
  "No followed companies match.": ["Kein Unternehmen, dem du folgst, passt.", "Aucune entreprise suivie ne correspond.", "Nessuna azienda seguita corrisponde.", "Ninguna empresa seguida coincide."],
  "Try another name, or browse all companies.": ["Versuche einen anderen Namen oder sieh alle Unternehmen an.", "Essayez un autre nom ou parcourez toutes les entreprises.", "Prova un altro nome o sfoglia tutte le aziende.", "Prueba otro nombre o explora todas las empresas."],
  "Browse all companies ↗": ["Alle Unternehmen ansehen ↗", "Voir toutes les entreprises ↗", "Sfoglia tutte le aziende ↗", "Ver todas las empresas ↗"],
  "No requested companies match.": ["Keine angefragten Unternehmen passen.", "Aucune entreprise demandée ne correspond.", "Nessuna azienda richiesta corrisponde.", "Ninguna empresa solicitada coincide."],
  "Try another name to find your request.": ["Versuche einen anderen Namen für deine Anfrage.", "Essayez un autre nom pour retrouver votre demande.", "Prova un altro nome per trovare la tua richiesta.", "Prueba otro nombre para encontrar tu solicitud."],
  "Every edition needs its sources.": ["Jede Ausgabe braucht ihre Quellen.", "Chaque édition a besoin de sources.", "Ogni edizione ha bisogno delle sue fonti.", "Cada edición necesita sus fuentes."],
  "Request a company and track its progress here.": ["Frage ein Unternehmen an und verfolge hier den Fortschritt.", "Demandez une entreprise et suivez son ajout ici.", "Richiedi un’azienda e segui qui i suoi progressi.", "Solicita una empresa y sigue su progreso aquí."],
  "Not in our edition. Yet.": ["Noch nicht in unserer Ausgabe.", "Pas encore dans notre édition.", "Non ancora nella nostra edizione.", "Aún no está en nuestra edición."],
  "We don’t monitor a company matching “{query}”.": ["Wir überwachen kein Unternehmen, das zu „{query}“ passt.", "Nous ne suivons aucune entreprise correspondant à « {query} ».", "Non monitoriamo nessuna azienda corrispondente a “{query}”.", "No monitorizamos ninguna empresa que coincida con “{query}”."],
  "Request this company +": ["Dieses Unternehmen anfragen +", "Demander cette entreprise +", "Richiedi questa azienda +", "Solicitar esta empresa +"],
  "Loading more companies…": ["Weitere Unternehmen werden geladen…", "Chargement d’autres entreprises…", "Caricamento di altre aziende…", "Cargando más empresas…"],
  "All companies in our catalogue.": ["Alle Unternehmen in unserem Katalog.", "Toutes les entreprises de notre catalogue.", "Tutte le aziende del nostro catalogo.", "Todas las empresas de nuestro catálogo."],
  "All matching companies.": ["Alle passenden Unternehmen.", "Toutes les entreprises correspondantes.", "Tutte le aziende corrispondenti.", "Todas las empresas coincidentes."],
  "All your followed companies.": ["Alle Unternehmen, denen du folgst.", "Toutes vos entreprises suivies.", "Tutte le aziende che segui.", "Todas tus empresas seguidas."],
  "All your requested companies.": ["Alle deine angefragten Unternehmen.", "Toutes vos entreprises demandées.", "Tutte le aziende che hai richiesto.", "Todas tus empresas solicitadas."],
  // Settings and sign-in.
  "Settings.": ["Einstellungen.", "Réglages.", "Impostazioni.", "Ajustes."],
  "Make this edition yours.": ["Gestalte deine Ausgabe.", "Personnalisez votre édition.", "Rendi tua questa edizione.", "Haz tuya esta edición."],
  "Account": ["Konto", "Compte", "Account", "Cuenta"],
  "Your edition starts here.": ["Deine Ausgabe beginnt hier.", "Votre édition commence ici.", "La tua edizione inizia qui.", "Tu edición empieza aquí."],
  "Keep your searches, follow companies and see the latest matches.": ["Speichere deine Suchen, folge Unternehmen und sieh die neuesten Treffer.", "Conservez vos recherches, suivez des entreprises et consultez les dernières offres.", "Salva le tue ricerche, segui le aziende e guarda le offerte più recenti.", "Guarda búsquedas, sigue empresas y consulta las últimas coincidencias."],
  "Log out ↗": ["Abmelden ↗", "Se déconnecter ↗", "Esci ↗", "Salir ↗"],
  "Email address": ["E-Mail-Adresse", "Adresse e-mail", "Indirizzo email", "Correo electrónico"],
  "Check your email.": ["Sieh in dein Postfach.", "Consultez vos e-mails.", "Controlla la tua email.", "Revisa tu correo."],
  "The email comes from Justup. The code expires in 10 minutes.": ["Die E-Mail kommt von Justup. Der Code läuft in 10 Minuten ab.", "L’e-mail vient de Justup. Le code expire dans 10 minutes.", "L’email arriva da Justup. Il codice scade tra 10 minuti.", "El correo viene de Justup. El código caduca en 10 minutos."],
  "Check the email address.": ["Prüfe die E-Mail-Adresse.", "Vérifiez l’adresse e-mail.", "Controlla l’indirizzo email.", "Revisa la dirección de correo."],
  "We can’t send more codes right now.": ["Wir können gerade keine weiteren Codes senden.", "Nous ne pouvons plus envoyer de codes pour le moment.", "Al momento non possiamo inviare altri codici.", "Ahora mismo no podemos enviar más códigos."],
  "We can’t send more codes right now. Codes are sent again from {time}.": ["Wir können gerade keine weiteren Codes senden. Der Versand beginnt wieder am {time}.", "Nous ne pouvons plus envoyer de codes pour le moment. L’envoi reprend le {time}.", "Al momento non possiamo inviare altri codici. L’invio riprende il giorno {time}.", "Ahora mismo no podemos enviar más códigos. Volveremos a enviarlos a partir del {time}."],
  "Too many tries. Try again in {minutes} min.": ["Zu viele Versuche. Versuche es in {minutes} Min. erneut.", "Trop de tentatives. Réessayez dans {minutes} min.", "Troppi tentativi. Riprova tra {minutes} min.", "Demasiados intentos. Vuelve a intentarlo en {minutes} min."],
  "We sent a sign-in code to {email}.": ["Wir haben einen Anmeldecode an {email} geschickt.", "Nous avons envoyé un code de connexion à {email}.", "Abbiamo inviato un codice di accesso a {email}.", "Hemos enviado un código de acceso a {email}."],
  "Sign-in code": ["Anmeldecode", "Code de connexion", "Codice di accesso", "Código de acceso"],
  "Didn’t get it? Check your spam folder.": ["Nichts angekommen? Sieh im Spam-Ordner nach.", "Rien reçu ? Vérifiez vos courriers indésirables.", "Non è arrivato? Controlla la cartella spam.", "¿No te ha llegado? Revisa la carpeta de spam."],
  "Send a new code": ["Neuen Code senden", "Envoyer un nouveau code", "Invia un nuovo codice", "Enviar un código nuevo"],
  "New code sent.": ["Neuer Code gesendet.", "Nouveau code envoyé.", "Nuovo codice inviato.", "Código nuevo enviado."],
  "Use a different email": ["Andere E-Mail-Adresse verwenden", "Utiliser une autre adresse e-mail", "Usa un altro indirizzo email", "Usar otro correo"],
  "That code didn’t work. Check it and try again.": ["Dieser Code hat nicht funktioniert. Prüfe ihn und versuche es erneut.", "Ce code n’a pas fonctionné. Vérifiez-le et réessayez.", "Questo codice non ha funzionato. Controllalo e riprova.", "Ese código no ha funcionado. Revísalo y vuelve a intentarlo."],
  "That code has expired. Send a new one to continue.": ["Dieser Code ist abgelaufen. Lass dir einen neuen schicken, um weiterzumachen.", "Ce code a expiré. Demandez-en un nouveau pour continuer.", "Questo codice è scaduto. Richiedine uno nuovo per continuare.", "Ese código ha caducado. Pide uno nuevo para continuar."],
  "Sending the code…": ["Code wird gesendet…", "Envoi du code…", "Invio del codice…", "Enviando el código…"],
  "Tick the box to get your code.": ["Setze das Häkchen, um deinen Code zu erhalten.", "Cochez la case pour recevoir votre code.", "Spunta la casella per ricevere il codice.", "Marca la casilla para recibir tu código."],
  "We couldn’t confirm that you’re a person. Try again.": ["Wir konnten nicht feststellen, dass du ein Mensch bist. Versuche es erneut.", "Nous n’avons pas pu confirmer que vous êtes une personne. Réessayez.", "Non siamo riusciti a confermare che sei una persona. Riprova.", "No hemos podido confirmar que eres una persona. Vuelve a intentarlo."],
  "If it still doesn’t work, write to {email}.": ["Wenn es weiterhin nicht klappt, schreibe an {email}.", "Si cela ne fonctionne toujours pas, écrivez à {email}.", "Se continua a non funzionare, scrivi a {email}.", "Si sigue sin funcionar, escribe a {email}."],
  "The check that you’re a person isn’t working right now. Try again in a few minutes or use another browser.": ["Die Prüfung, ob du ein Mensch bist, funktioniert gerade nicht. Versuche es in ein paar Minuten erneut oder nutze einen anderen Browser.", "La vérification que vous êtes une personne ne fonctionne pas pour le moment. Réessayez dans quelques minutes ou utilisez un autre navigateur.", "Il controllo che sei una persona al momento non funziona. Riprova tra qualche minuto o usa un altro browser.", "La comprobación de que eres una persona no funciona en este momento. Vuelve a intentarlo dentro de unos minutos o usa otro navegador."],
  "To confirm, we’ll send a code to {email}.": ["Zur Bestätigung schicken wir einen Code an {email}.", "Pour confirmer, nous enverrons un code à {email}.", "Per confermare, invieremo un codice a {email}.", "Para confirmar, enviaremos un código a {email}."],
  "Send the code": ["Code senden", "Envoyer le code", "Invia il codice", "Enviar el código"],
  "We sent a code to {email}. Enter it to delete your account.": ["Wir haben einen Code an {email} geschickt. Gib ihn ein, um dein Konto zu löschen.", "Nous avons envoyé un code à {email}. Saisissez-le pour supprimer votre compte.", "Abbiamo inviato un codice a {email}. Inseriscilo per eliminare il tuo account.", "Hemos enviado un código a {email}. Introdúcelo para eliminar tu cuenta."],
  "Deletion code": ["Löschcode", "Code de suppression", "Codice di eliminazione", "Código de eliminación"],
  // Change address, undo, and account closing.
  "Change address": ["Adresse ändern", "Changer d’adresse", "Cambia indirizzo", "Cambiar dirección"],
  "Close change address": ["Adresse ändern schließen", "Fermer le changement d’adresse", "Chiudi cambio indirizzo", "Cerrar cambio de dirección"],
  "New email address": ["Neue E-Mail-Adresse", "Nouvelle adresse e-mail", "Nuovo indirizzo email", "Nuevo correo electrónico"],
  "We send a code to the new address, and a notice to {email}. For 14 days the change can be undone from {email}. If you delete the account in that time without a code from {email}, it closes at once and is deleted when the 14 days are over.": ["Wir schicken einen Code an die neue Adresse und einen Hinweis an {email}. 14 Tage lang lässt sich die Änderung von {email} aus rückgängig machen. Wenn du das Konto in dieser Zeit ohne Code von {email} löschst, wird es sofort geschlossen und nach Ablauf der 14 Tage gelöscht.", "Nous envoyons un code à la nouvelle adresse et un avis à {email}. Pendant 14 jours, le changement peut être annulé depuis {email}. Si vous supprimez le compte pendant cette période sans code envoyé à {email}, il est fermé immédiatement et supprimé à la fin des 14 jours.", "Inviamo un codice al nuovo indirizzo e un avviso a {email}. Per 14 giorni la modifica può essere annullata da {email}. Se elimini l’account in questo periodo senza un codice da {email}, viene chiuso subito ed eliminato allo scadere dei 14 giorni.", "Enviamos un código a la nueva dirección y un aviso a {email}. Durante 14 días el cambio se puede deshacer desde {email}. Si eliminas la cuenta en ese plazo sin un código de {email}, se cierra de inmediato y se elimina al terminar los 14 días."],
  "We sent a code to {email}.": ["Wir haben einen Code an {email} geschickt.", "Nous avons envoyé un code à {email}.", "Abbiamo inviato un codice a {email}.", "Hemos enviado un código a {email}."],
  "Verification code": ["Bestätigungscode", "Code de vérification", "Codice di verifica", "Código de verificación"],
  "Changing your address…": ["Adresse wird geändert…", "Changement d’adresse…", "Cambio dell’indirizzo…", "Cambiando tu dirección…"],
  "Address changed.": ["Adresse geändert.", "Adresse modifiée.", "Indirizzo modificato.", "Dirección cambiada."],
  "Your address is now {email}. Your other devices are signed out.": ["Deine Adresse ist jetzt {email}. Deine anderen Geräte sind abgemeldet.", "Votre adresse est maintenant {email}. Vos autres appareils sont déconnectés.", "Il tuo indirizzo ora è {email}. Gli altri tuoi dispositivi sono disconnessi.", "Tu dirección ahora es {email}. Se ha cerrado sesión en tus otros dispositivos."],
  "Stripe sends receipts to the address you gave there. Change it under Manage plan.": ["Stripe schickt Belege an die Adresse, die du dort angegeben hast. Ändere sie unter Abo verwalten.", "Stripe envoie les reçus à l’adresse que vous y avez indiquée. Modifiez-la dans Gérer l’abonnement.", "Stripe invia le ricevute all’indirizzo che hai indicato lì. Cambialo in Gestisci l’abbonamento.", "Stripe envía los recibos a la dirección que indicaste allí. Cámbiala en Gestionar plan."],
  "Changed on {changedDate}. Can be undone from the previous address until {undoDate}.": ["Geändert am {changedDate}. Kann von der vorherigen Adresse bis {undoDate} rückgängig gemacht werden.", "Modifiée le {changedDate}. Peut être annulée depuis l’adresse précédente jusqu’au {undoDate}.", "Modificato il giorno {changedDate}. Può essere annullato dall’indirizzo precedente fino al giorno {undoDate}.", "Cambiada el {changedDate}. Se puede deshacer desde la dirección anterior hasta el {undoDate}."],
  "The address of this account was changed on {date}. Take the account back?": ["Die Adresse dieses Kontos wurde am {date} geändert. Das Konto zurücknehmen?", "L’adresse de ce compte a été modifiée le {date}. Reprendre le compte ?", "L’indirizzo di questo account è stato modificato il giorno {date}. Vuoi riprendere l’account?", "La dirección de esta cuenta se cambió el {date}. ¿Recuperar la cuenta?"],
  "It was closed on {closedDate} and will be deleted on {deleteDate}.": ["Es wurde am {closedDate} geschlossen und wird am {deleteDate} gelöscht.", "Il a été fermé le {closedDate} et sera supprimé le {deleteDate}.", "È stato chiuso il giorno {closedDate} e verrà eliminato il giorno {deleteDate}.", "Se cerró el {closedDate} y se eliminará el {deleteDate}."],
  "Take it back": ["Zurücknehmen", "Le reprendre", "Riprendilo", "Recuperarla"],
  "Leave it": ["So lassen", "Laisser ainsi", "Lascia così", "Dejarla así"],
  "Taking the account back…": ["Konto wird zurückgenommen…", "Reprise du compte…", "Ripristino dell’account…", "Recuperando la cuenta…"],
  "Plus is not renewed. You can resume it under Manage plan.": ["Plus wird nicht verlängert. Unter Abo verwalten kannst du die Verlängerung fortsetzen.", "Plus n’est pas renouvelé. Vous pouvez le reprendre dans Gérer l’abonnement.", "Plus non viene rinnovato. Puoi riprenderlo in Gestisci l’abbonamento.", "Plus no se renueva. Puedes reanudarlo en Gestionar plan."],
  "Account closed.": ["Konto geschlossen.", "Compte fermé.", "Account chiuso.", "Cuenta cerrada."],
  "This account is closed and will be deleted on {date}.": ["Dieses Konto ist geschlossen und wird am {date} gelöscht.", "Ce compte est fermé et sera supprimé le {date}.", "Questo account è chiuso e verrà eliminato il giorno {date}.", "Esta cuenta está cerrada y se eliminará el {date}."],
  "Close": ["Schließen", "Fermer", "Chiudi", "Cerrar"],
  "Your address was changed on {date}. To delete the account now, we send a code to your previous address.": ["Deine Adresse wurde am {date} geändert. Um das Konto jetzt zu löschen, schicken wir einen Code an deine vorherige Adresse.", "Votre adresse a été modifiée le {date}. Pour supprimer le compte maintenant, nous envoyons un code à votre adresse précédente.", "Il tuo indirizzo è stato modificato il giorno {date}. Per eliminare subito l’account, inviamo un codice al tuo indirizzo precedente.", "Tu dirección se cambió el {date}. Para eliminar la cuenta ahora, enviamos un código a tu dirección anterior."],
  "I can no longer read that mailbox.": ["Ich habe keinen Zugriff mehr auf dieses Postfach.", "Je ne peux plus lire cette boîte mail.", "Non posso più leggere quella casella di posta.", "Ya no puedo leer ese buzón."],
  "We sent a code to your previous address. Enter it to delete your account.": ["Wir haben einen Code an deine vorherige Adresse geschickt. Gib ihn ein, um dein Konto zu löschen.", "Nous avons envoyé un code à votre adresse précédente. Saisissez-le pour supprimer votre compte.", "Abbiamo inviato un codice al tuo indirizzo precedente. Inseriscilo per eliminare il tuo account.", "Hemos enviado un código a tu dirección anterior. Introdúcelo para eliminar tu cuenta."],
  "Your account closes now and Plus is not renewed. It is deleted on {date}. Until then only your previous address can take it back.": ["Dein Konto wird jetzt geschlossen, und Plus wird nicht verlängert. Es wird am {date} gelöscht. Bis dahin kann nur deine vorherige Adresse es zurücknehmen.", "Votre compte est fermé maintenant et Plus n’est pas renouvelé. Il sera supprimé le {date}. D’ici là, seule votre adresse précédente peut le reprendre.", "Il tuo account viene chiuso ora e Plus non viene rinnovato. Verrà eliminato il giorno {date}. Fino ad allora solo il tuo indirizzo precedente può riprenderlo.", "Tu cuenta se cierra ahora y Plus no se renueva. Se eliminará el {date}. Hasta entonces, solo tu dirección anterior puede recuperarla."],
  "We sent a code to {email}. Enter it to close your account.": ["Wir haben einen Code an {email} geschickt. Gib ihn ein, um dein Konto zu schließen.", "Nous avons envoyé un code à {email}. Saisissez-le pour fermer votre compte.", "Abbiamo inviato un codice a {email}. Inseriscilo per chiudere il tuo account.", "Hemos enviado un código a {email}. Introdúcelo para cerrar tu cuenta."],
  "Close account": ["Konto schließen", "Fermer le compte", "Chiudi account", "Cerrar cuenta"],
  "Closing your account…": ["Konto wird geschlossen…", "Fermeture du compte…", "Chiusura dell’account…", "Cerrando tu cuenta…"],
  "Your account is closed and will be deleted on {date}.": ["Dein Konto ist geschlossen und wird am {date} gelöscht.", "Votre compte est fermé et sera supprimé le {date}.", "Il tuo account è chiuso e verrà eliminato il giorno {date}.", "Tu cuenta está cerrada y se eliminará el {date}."],
  "There is already an account with this address. Choose another, or delete that account first.": ["Es gibt bereits ein Konto mit dieser Adresse. Wähle eine andere oder lösche zuerst jenes Konto.", "Il existe déjà un compte avec cette adresse. Choisissez-en une autre ou supprimez d’abord ce compte.", "Esiste già un account con questo indirizzo. Scegline un altro oppure elimina prima quell’account.", "Ya existe una cuenta con esta dirección. Elige otra o elimina primero esa cuenta."],
  "This is already your address.": ["Das ist bereits deine Adresse.", "C’est déjà votre adresse.", "Questo è già il tuo indirizzo.", "Esta ya es tu dirección."],
  "Your address was changed recently. Wait until the 14-day undo period ends before changing it again.": ["Deine Adresse wurde vor Kurzem geändert. Warte, bis die 14-tägige Frist abgelaufen ist, bevor du sie erneut änderst.", "Votre adresse a été modifiée récemment. Attendez la fin du délai de 14 jours avant de la changer à nouveau.", "Il tuo indirizzo è stato modificato di recente. Attendi la fine del periodo di 14 giorni prima di cambiarlo di nuovo.", "Tu dirección se cambió hace poco. Espera a que termine el plazo de 14 días antes de cambiarla de nuevo."],
  "The address of this account was changed.": ["Die Adresse dieses Kontos wurde geändert.", "L’adresse de ce compte a été modifiée.", "L’indirizzo di questo account è stato modificato.", "La dirección de esta cuenta ha sido cambiada."],
  "This address change can no longer be undone.": ["Diese Adressänderung kann nicht mehr rückgängig gemacht werden.", "Ce changement d’adresse ne peut plus être annulé.", "Questa modifica dell’indirizzo non può più essere annullata.", "Este cambio de dirección ya no se puede deshacer."],
  "This account is closed and will be deleted when the 14-day period ends.": ["Dieses Konto ist geschlossen und wird nach Ablauf der 14 Tage gelöscht.", "Ce compte est fermé et sera supprimé à la fin du délai de 14 jours.", "Questo account è chiuso e verrà eliminato allo scadere dei 14 giorni.", "Esta cuenta está cerrada y se eliminará al terminar el plazo de 14 días."],
  "Sign in ↗": ["Anmelden ↗", "Se connecter ↗", "Accedi ↗", "Entrar ↗"],
  "Your access": ["Dein Zugang", "Votre accès", "Il tuo accesso", "Tu acceso"],
  "Signed out": ["Abgemeldet", "Déconnecté", "Disconnesso", "Sin sesión"],
  "Justup Plus": ["Justup Plus", "Justup Plus", "Justup Plus", "Justup Plus"],
  "Free week": ["Kostenlose Woche", "Semaine gratuite", "Settimana gratuita", "Semana gratis"],
  "Welcome month": ["Willkommensmonat", "Mois de bienvenue", "Mese di benvenuto", "Mes de bienvenida"],
  "Free period ended": ["Kostenloser Zeitraum abgelaufen", "Période gratuite terminée", "Periodo gratuito terminato", "Periodo gratuito terminado"],
  "Paid access ended": ["Bezahlter Zugang abgelaufen", "Accès payant terminé", "Accesso a pagamento terminato", "Acceso de pago terminado"],
  "Your first week of full access is free. No card required.": ["Deine erste Woche mit vollem Zugang ist kostenlos. Keine Karte nötig.", "Votre première semaine d’accès complet est gratuite. Aucune carte requise.", "La tua prima settimana di accesso completo è gratuita. Nessuna carta richiesta.", "Tu primera semana de acceso completo es gratis. No necesitas tarjeta."],
  "Renews on {date}.": ["Verlängerung am {date}.", "Renouvellement le {date}.", "Si rinnova il giorno {date}.", "Se renueva el {date}."],
  "Access continues until {date}.": ["Zugang bleibt bis {date} bestehen.", "Accès maintenu jusqu’au {date}.", "Accesso fino al giorno {date}.", "Acceso hasta el {date}."],
  "Language & display": ["Sprache & Anzeige", "Langue et affichage", "Lingua e visualizzazione", "Idioma y pantalla"],
  "Browser preference": ["Browsereinstellung", "Préférence du navigateur", "Preferenza del browser", "Preferencia del navegador"],
  "Browser preference: {language}": ["Browsereinstellung: {language}", "Préférence du navigateur : {language}", "Preferenza del browser: {language}", "Preferencia del navegador: {language}"],
  "Job titles and company descriptions stay in their original language.": ["Stellentitel und Unternehmensbeschreibungen bleiben in der Originalsprache.", "Les intitulés de poste et descriptions d’entreprise conservent leur langue d’origine.", "I titoli degli annunci e le descrizioni delle aziende restano nella lingua originale.", "Los títulos de empleo y descripciones de empresa conservan su idioma original."],
  "Sign in for your first free week, saved searches and followed companies.": ["Melde dich an: für die erste kostenlose Woche, gespeicherte Suchen und Unternehmen, denen du folgst.", "Connectez-vous pour votre première semaine gratuite, vos recherches enregistrées et vos entreprises suivies.", "Accedi per la tua prima settimana gratuita, le ricerche salvate e le aziende seguite.", "Inicia sesión para disfrutar de tu primera semana gratis, guardar búsquedas y seguir empresas."],
  // Membership.
  "Manage plan ↗": ["Abo verwalten ↗", "Gérer l’abonnement ↗", "Gestisci l’abbonamento ↗", "Gestionar plan ↗"],
  "← Settings": ["← Einstellungen", "← Réglages", "← Impostazioni", "← Ajustes"],
  "Your Plus edition.": ["Deine Plus-Ausgabe.", "Votre édition Plus.", "La tua edizione Plus.", "Tu edición Plus."],
  "Keep your edition coming.": ["Bleib bei deiner Ausgabe.", "Gardez votre édition.", "Continua con la tua edizione.", "Sigue con tu edición."],
  "Full access.": ["Voller Zugang.", "Accès complet.", "Accesso completo.", "Acceso completo."],
  "See the newest matches from company career pages, always in recency order.": ["Sieh die neuesten Treffer von Unternehmens-Karriereseiten, immer nach Aktualität sortiert.", "Consultez les dernières offres des pages carrière des entreprises, toujours de la plus récente à la plus ancienne.", "Consulta le offerte più recenti dalle pagine carriere delle aziende, sempre in ordine di data.", "Consulta las últimas coincidencias de las páginas de empleo de las empresas, siempre por fecha."],
  "Matches from the last 14 days, including the newest": ["Treffer der letzten 14 Tage, auch die neuesten", "Les offres correspondantes des 14 derniers jours, y compris les plus récentes", "Offerte pertinenti degli ultimi 14 giorni, comprese le più recenti", "Coincidencias de los últimos 14 días, incluidas las más recientes"],
  "Live updates as matching jobs arrive": ["Live-Updates bei neuen passenden Stellen", "Mises à jour en direct des nouvelles offres", "Aggiornamenti in tempo reale all’arrivo di nuove offerte", "Actualizaciones en directo de nuevas coincidencias"],
  "Saved searches and followed companies": ["Gespeicherte Suchen und Unternehmen, denen du folgst", "Recherches enregistrées et entreprises suivies", "Ricerche salvate e aziende seguite", "Búsquedas guardadas y empresas seguidas"],
  "Priority for your company requests": ["Priorität für deine Unternehmensanfragen", "Priorité pour vos demandes d’ajout d’entreprise", "Priorità per le tue richieste di aziende", "Prioridad para tus solicitudes de empresas"],
  "Employers can’t buy a place in your results.": ["Arbeitgeber können keinen Platz in deinen Ergebnissen kaufen.", "Les employeurs ne peuvent pas acheter leur place dans vos résultats.", "I datori di lavoro non possono comprare un posto nei tuoi risultati.", "Las empresas no pueden comprar una posición en tus resultados."],
  "Your first week": ["Deine erste Woche", "Votre première semaine", "La tua prima settimana", "Tu primera semana"],
  "Start with full access.": ["Starte mit vollem Zugang.", "Commencez avec l’accès complet.", "Inizia con l’accesso completo.", "Empieza con acceso completo."],
  "Try your edition free for a week. No card required.": ["Nutze deine Ausgabe eine Woche kostenlos. Keine Karte nötig.", "Essayez votre édition gratuitement pendant une semaine. Aucune carte requise.", "La tua edizione, gratis per una settimana. Nessuna carta richiesta.", "Tu edición, gratis durante una semana. Sin tarjeta."],
  "Free week active": ["Kostenlose Woche aktiv", "Semaine gratuite active", "Settimana gratuita attiva", "Semana gratis activa"],
  "Plus active": ["Plus aktiv", "Plus actif", "Plus attivo", "Plus activo"],
  "Choose your rhythm": ["Wähle deinen Rhythmus", "Choisissez votre rythme", "Scegli il tuo ritmo", "Elige tu ritmo"],
  "Weekly": ["Wöchentlich", "Hebdomadaire", "Settimanale", "Semanal"],
  "Monthly": ["Monatlich", "Mensuel", "Mensile", "Mensual"],
  "Cancel renewal at any time": ["Jederzeit kündbar", "Renouvellement annulable à tout moment", "Rinnovo annullabile in qualsiasi momento", "Cancela la renovación cuando quieras"],
  "/week": ["/Woche", "/semaine", "/settimana", "/semana"],
  "/month": ["/Monat", "/mois", "/mese", "/mes"],
  "Continue with Plus ↗": ["Mit Plus weiter ↗", "Continuer avec Plus ↗", "Continua con Plus ↗", "Continuar con Plus ↗"],
  "Cancelling renewal keeps access open through your paid period.": ["Bei Kündigung bleibt der Zugang bis zum Ende des bezahlten Zeitraums offen.", "L’annulation du renouvellement conserve l’accès jusqu’à la fin de la période payée.", "Annullando il rinnovo, l’accesso resta aperto fino alla fine del periodo pagato.", "Cancelar la renovación mantiene el acceso hasta el final del periodo pagado."],
  "No automatic charge at the end of your free period.": ["Keine automatische Abbuchung nach dem kostenlosen Zeitraum.", "Aucun prélèvement automatique à la fin de la période gratuite.", "Nessun addebito automatico alla fine del periodo gratuito.", "Sin cobro automático al terminar el periodo gratuito."],
  "Cancel renewal": ["Verlängerung kündigen", "Annuler le renouvellement", "Annulla il rinnovo", "Cancelar renovación"],
  "Resume renewal": ["Verlängerung fortsetzen", "Reprendre le renouvellement", "Riprendi il rinnovo", "Reanudar renovación"],
  "Your subscription": ["Dein Abo", "Votre abonnement", "Il tuo abbonamento", "Tu suscripción"],
  "Cancel renewal?": ["Verlängerung kündigen?", "Annuler le renouvellement ?", "Annullare il rinnovo?", "¿Cancelar la renovación?"],
  "Keep subscription": ["Abo behalten", "Conserver l’abonnement", "Mantieni l’abbonamento", "Mantener suscripción"],
  "Your access stays open through the current paid period. Your searches and followed companies stay saved.": ["Dein Zugang bleibt bis zum Ende des bezahlten Zeitraums offen. Suchen und gefolgte Unternehmen bleiben gespeichert.", "Votre accès reste ouvert jusqu’à la fin de la période payée. Vos recherches et entreprises suivies restent enregistrées.", "Il tuo accesso resta aperto fino alla fine del periodo pagato. Le tue ricerche e le aziende seguite restano salvate.", "Tu acceso continúa hasta el final del periodo pagado. Tus búsquedas y empresas seguidas se conservan."],
  "Your last payment failed, so your subscription ends now and no further payment is taken. Your searches and followed companies stay saved.": ["Deine letzte Zahlung ist fehlgeschlagen. Dein Abo endet deshalb sofort, und es wird nichts mehr abgebucht. Suchen und gefolgte Unternehmen bleiben gespeichert.", "Votre dernier paiement a échoué : votre abonnement prend donc fin immédiatement et aucun autre paiement n’est prélevé. Vos recherches et entreprises suivies restent enregistrées.", "Il tuo ultimo pagamento non è riuscito, quindi l’abbonamento termina subito e non viene addebitato altro. Le tue ricerche e le aziende seguite restano salvate.", "Tu último pago ha fallado, así que tu suscripción termina ahora y no se cobra nada más. Tus búsquedas y empresas seguidas se conservan."],
  "Renewal resumed.": ["Verlängerung fortgesetzt.", "Renouvellement repris.", "Rinnovo ripreso.", "Renovación reanudada."],
  "Renewal cancelled. Your current access stays open.": ["Verlängerung gekündigt. Der aktuelle Zugang bleibt offen.", "Renouvellement annulé. Votre accès actuel reste ouvert.", "Rinnovo annullato. Il tuo accesso attuale resta aperto.", "Renovación cancelada. Tu acceso actual sigue abierto."],
  "Renewal cancelled.": ["Verlängerung gekündigt.", "Renouvellement annulé.", "Rinnovo annullato.", "Renovación cancelada."],
  "Your last payment is still being checked. If you cancel now, your subscription no longer renews, but a payment that has already started can still be taken. Your searches and followed companies stay saved.": ["Deine letzte Zahlung wird noch geprüft. Wenn du jetzt kündigst, verlängert sich dein Abo nicht mehr, eine bereits begonnene Zahlung kann aber noch abgebucht werden. Suchen und gefolgte Unternehmen bleiben gespeichert.", "Votre dernier paiement est encore en cours de vérification. Si vous annulez maintenant, votre abonnement ne se renouvelle plus, mais un paiement déjà commencé peut encore être prélevé. Vos recherches et entreprises suivies restent enregistrées.", "Il tuo ultimo pagamento è ancora in verifica. Se annulli ora, il tuo abbonamento non si rinnova più, ma un pagamento già avviato può ancora essere addebitato. Le tue ricerche e le aziende seguite restano salvate.", "Tu último pago aún se está comprobando. Si cancelas ahora, tu suscripción ya no se renueva, pero un pago que ya ha empezado aún se puede cobrar. Tus búsquedas y empresas seguidas se conservan."],
  "Subscription ended. You won’t be charged again.": ["Abo beendet. Es wird nichts mehr abgebucht.", "Abonnement terminé. Vous ne serez plus débité.", "Abbonamento terminato. Non ti verrà addebitato altro.", "Suscripción terminada. No se te cobrará nada más."],
  "Your subscription has ended. Choose a plan to continue.": ["Dein Abo ist beendet. Wähle ein neues Abo, um fortzufahren.", "Votre abonnement a pris fin. Choisissez une offre pour continuer.", "Il tuo abbonamento è terminato. Scegli un piano per continuare.", "Tu suscripción ha terminado. Elige un plan para continuar."],
  "This subscription cannot be renewed because a payment was refunded or disputed. You can choose a plan again when it ends.": ["Dieses Abo kann nicht verlängert werden, weil eine Zahlung erstattet oder bei der Bank beanstandet wurde. Nach seinem Ende kannst du ein neues Abo wählen.", "Cet abonnement ne peut pas être renouvelé, car un paiement a été remboursé ou contesté. Vous pourrez choisir une nouvelle offre lorsqu’il aura pris fin.", "Questo abbonamento non può essere rinnovato perché un pagamento è stato rimborsato o contestato. Potrai scegliere di nuovo un piano quando sarà terminato.", "Esta suscripción no se puede renovar porque un pago se reembolsó o se reclamó ante el banco. Podrás elegir un plan de nuevo cuando termine."],
  "Your next period has started and its payment is already being taken. If you cancel now, you still pay for it and your access runs until {date}. Your searches and followed companies stay saved.": ["Dein nächster Zeitraum hat begonnen, und die Zahlung dafür läuft bereits. Wenn du jetzt kündigst, bezahlst du ihn noch, und dein Zugang bleibt bis {date} offen. Suchen und gefolgte Unternehmen bleiben gespeichert.", "Votre nouvelle période a commencé et son paiement est déjà en cours. Si vous annulez maintenant, elle reste due et votre accès est ouvert jusqu’au {date}. Vos recherches et entreprises suivies restent enregistrées.", "Il nuovo periodo è iniziato e il pagamento è già in corso. Se annulli ora, lo paghi comunque e il tuo accesso resta aperto fino al giorno {date}. Le tue ricerche e le aziende seguite restano salvate.", "Tu nuevo periodo ha empezado y su pago ya está en curso. Si cancelas ahora, lo pagas igualmente y tu acceso continúa hasta el {date}. Tus búsquedas y empresas seguidas se conservan."],
  "Your next period has started and its payment is already being taken. If you cancel now, you still pay for it and your access runs until it ends. Your searches and followed companies stay saved.": ["Dein nächster Zeitraum hat begonnen, und die Zahlung dafür läuft bereits. Wenn du jetzt kündigst, bezahlst du ihn noch, und dein Zugang bleibt bis zu seinem Ende offen. Suchen und gefolgte Unternehmen bleiben gespeichert.", "Votre nouvelle période a commencé et son paiement est déjà en cours. Si vous annulez maintenant, elle reste due et votre accès est ouvert jusqu’à sa fin. Vos recherches et entreprises suivies restent enregistrées.", "Il nuovo periodo è iniziato e il pagamento è già in corso. Se annulli ora, lo paghi comunque e il tuo accesso resta aperto fino alla sua fine. Le tue ricerche e le aziende seguite restano salvate.", "Tu nuevo periodo ha empezado y su pago ya está en curso. Si cancelas ahora, lo pagas igualmente y tu acceso continúa hasta que termine. Tus búsquedas y empresas seguidas se conservan."],
  "If you subscribe now, you pay today and your paid period starts today. Your free access until {date} is not added.": ["Wenn du jetzt ein Abo abschließt, bezahlst du heute, und der bezahlte Zeitraum beginnt heute. Dein kostenloser Zugang bis {date} wird nicht angerechnet.", "Si vous vous abonnez maintenant, vous payez aujourd’hui et votre période payée commence aujourd’hui. Votre accès gratuit jusqu’au {date} ne s’y ajoute pas.", "Se ti abboni ora, paghi oggi e il periodo pagato inizia oggi. Il tuo accesso gratuito fino al giorno {date} non si aggiunge.", "Si te suscribes ahora, pagas hoy y tu periodo pagado empieza hoy. Tu acceso gratuito hasta el {date} no se añade."],
  "Your cancellation is not confirmed yet. We keep trying until it is.": ["Deine Kündigung ist noch nicht bestätigt. Wir versuchen es weiter, bis sie bestätigt ist.", "Votre annulation n’est pas encore confirmée. Nous continuons d’essayer jusqu’à ce qu’elle le soit.", "Il tuo annullamento non è ancora confermato. Continuiamo a provare finché non lo sarà.", "Tu cancelación aún no está confirmada. Seguiremos intentándolo hasta que lo esté."],
  "We couldn’t check yet whether a payment was made. This page keeps trying.": ["Wir konnten noch nicht prüfen, ob eine Zahlung eingegangen ist. Diese Seite versucht es weiter.", "Nous n’avons pas encore pu vérifier si un paiement a été effectué. Cette page continue d’essayer.", "Non abbiamo ancora potuto verificare se è stato effettuato un pagamento. Questa pagina continua a provare.", "Todavía no hemos podido comprobar si se ha realizado un pago. Esta página lo sigue intentando."],
  "“{name}” can mean several places, and all of these are searched: {places}. Add a country or a region to choose one.": ["„{name}“ kann mehrere Orte meinen, und alle werden durchsucht: {places}. Füge ein Land oder eine Region hinzu, um einen auszuwählen.", "« {name} » peut désigner plusieurs lieux, et tous sont inclus dans la recherche : {places}. Ajoutez un pays ou une région pour en choisir un.", "“{name}” può indicare più luoghi, e la ricerca li include tutti: {places}. Aggiungi un paese o una regione per sceglierne uno.", "«{name}» puede referirse a varios lugares, y se busca en todos ellos: {places}. Añade un país o una región para elegir uno."],
  "“{name}” can mean {total} places, and the {shown} largest are searched: {places}. Add a country or a region to choose one.": ["„{name}“ kann {total} Orte meinen, und die {shown} größten werden durchsucht: {places}. Füge ein Land oder eine Region hinzu, um einen auszuwählen.", "« {name} » peut désigner {total} lieux, et les {shown} plus grands sont inclus dans la recherche : {places}. Ajoutez un pays ou une région pour en choisir un.", "“{name}” può indicare {total} luoghi, e la ricerca include i {shown} più grandi: {places}. Aggiungi un paese o una regione per sceglierne uno.", "«{name}» puede referirse a {total} lugares, y se busca en los {shown} más grandes: {places}. Añade un país o una región para elegir uno."],
  "The search is limited to {places}, but “{text}” may mean something else. Name the place, as in “in {places}”, to be certain.": ["Die Suche ist auf {places} begrenzt, aber „{text}“ kann etwas anderes meinen. Nenne den Ort, etwa „in {places}“, um sicherzugehen.", "La recherche est limitée à {places}, mais « {text} » peut vouloir dire autre chose. Précisez le lieu, par exemple « à {places} », pour en être sûr.", "La ricerca è limitata a {places}, ma “{text}” può significare altro. Indica il luogo, ad esempio “in {places}”, per essere sicuro.", "La búsqueda se limita a {places}, pero «{text}» puede significar otra cosa. Indica el lugar, por ejemplo «en {places}», para asegurarte."],
} as const satisfies Record<string, readonly [string, string, string, string]>;
export type MessageKey = keyof typeof messages;
const languageIndex = { de: 0, fr: 1, it: 2, es: 3 } as const;
export function translate(locale: InterfaceLocale, key: MessageKey, params: Record<string, string | number> = {}): string {
  const template = locale === 'en' ? key : messages[key][languageIndex[locale]];
  return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/gu, (match, name: string) => params[name] === undefined ? match : String(params[name]));
}
// How the server's messages name the end of a daily limit; readers see their local time.
export const DAILY_RESET = '00:00 UTC';
// This helper is only for application-owned status and transport text, never job/model content.
export function translateNotice(locale: InterfaceLocale, text: string): string {
  if (Object.hasOwn(messages, text)) return translate(locale, text as MessageKey);
  const timed = text.replace(DAILY_RESET, '{time}');
  if (timed !== text && Object.hasOwn(messages, timed)) return translate(locale, timed as MessageKey, { time: dailyResetTime(locale) });
  const prefixes = ['Saved workspace unavailable.', 'Viewed status is not synced yet.'] as const;
  for (const prefix of prefixes) if (text.startsWith(prefix + ' '))
    return `${translate(locale, prefix)} ${translateNotice(locale, text.slice(prefix.length + 1))}`;
  const suffixes = ['Your newer edits have not been applied.', 'The last accepted revision and its results are unchanged.', 'The last accepted search is unchanged.'] as const;
  for (const suffix of suffixes) if (text.endsWith(' ' + suffix))
    return `${translateNotice(locale, text.slice(0, -suffix.length - 1))} ${translate(locale, suffix)}`;
  const reference = text.match(/^(.*) Reference: ([^\n]+)\.$/u);
  if (reference) return `${translateNotice(locale, reference[1] ?? '')} ${translate(locale, 'Reference: {reference}.', { reference: reference[2] ?? '' })}`;
  const contact = text.match(/^(.*) If it still doesn’t work, write to (\S+@\S+)\.$/u);
  if (contact) return `${translateNotice(locale, contact[1] ?? '')} ${translate(locale, 'If it still doesn’t work, write to {email}.', { email: contact[2] ?? '' })}`;
  const paused = text.match(/^We can’t send more codes right now\. Codes are sent again from (\S+Z)\.$/u);
  if (paused) return translate(locale, 'We can’t send more codes right now. Codes are sent again from {time}.', { time: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(paused[1] ?? '')) });
  const wait = text.match(/^Too many tries\. Try again in (\d+) min\.$/u);
  if (wait) return translate(locale, 'Too many tries. Try again in {minutes} min.', { minutes: Number(wait[1]).toLocaleString(locale) });
  const retry = text.match(/^(.*) Try again after (\d+) (seconds?|minutes|hours)\.$/u);
  if (retry) {
    const count = Number(retry[2]);
    const wait = retry[3] === 'hours' ? translate(locale, 'Try again after {hours} hours.', { hours: count.toLocaleString(locale) })
      : retry[3] === 'minutes' ? translate(locale, 'Try again after {minutes} minutes.', { minutes: count.toLocaleString(locale) })
      : translateCount(locale, count, { one: 'Try again after {count} second.', other: 'Try again after {count} seconds.' });
    return `${translateNotice(locale, retry[1] ?? '')} ${wait}`;
  }
  return text;
}

// The singular of messages whose English reads the same for every number.
const singulars = {
  "new / 7 days": ["neu / 7 Tage", "nouvelle / 7 jours", "nuovo / 7 giorni", "nueva / 7 días"],
} as const satisfies Partial<Record<MessageKey, readonly [string, string, string, string]>>;
export function translateCount(locale: InterfaceLocale, count: number, keys: {one: MessageKey; other: MessageKey} | keyof typeof singulars): string {
  const one = new Intl.PluralRules(locale).select(count) === 'one';
  if (typeof keys === 'string') return locale !== 'en' && one ? singulars[keys][languageIndex[locale]] : translate(locale, keys);
  const key = one ? keys.one : keys.other;
  return translate(locale, key, {count: new Intl.NumberFormat(locale).format(count)});
}
