/** The words of the credential request (dialog and card), in English and Spanish. */
import { makeSay } from "./i18n"

export const EN = {
  brand: "apex",
  dialogTitle: "apex: credential",
  entryAdd: "Add credential · {name}",
  entryEdit: "Edit credential · {name}",
  approval: "Approval",
  phoneOpen: "A phone page is also open. Answering here closes it.",
  refused: "This window can no longer answer this credential request. Answer it where it is still open.",
  alreadyAnswered: "This credential request was already answered somewhere else. What you typed here was not used.",
  answeredElsewhere: "A credential request was answered on your phone or in another window.",
  openedDialog: "Credential request «{name}» is open in a dialog.",
  openedCard: "Credential request «{name}» is above the message box.",
  strip: "Credential request «{name}» · Open",
  stripHelp: "Open the credential request",
  required: "required",
  optional: "Optional",
  cancel: "Cancel",
  save: "Save",
  close: "Close",
  writes: "Also allow requests that change data (POST, PUT, PATCH, DELETE)",
  errInvalid: "Some fields are empty or not valid. Check them and try again.",
  errSend: "Could not send the answer. Try again in a moment.",
  errRejected: "The answer was not accepted. Try again.",
}

export const ES: Record<keyof typeof EN, string> = {
  brand: "apex",
  dialogTitle: "apex: credencial",
  entryAdd: "Añadir credencial · {name}",
  entryEdit: "Editar credencial · {name}",
  approval: "Aprobación",
  phoneOpen: "También hay una página abierta en el móvil. Si respondes aquí, se cierra.",
  refused: "Esta ventana ya no puede responder esta petición de credencial. Respóndela donde siga abierta.",
  alreadyAnswered: "Esta petición de credencial ya se respondió en otro sitio. Lo que escribiste aquí no se usó.",
  answeredElsewhere: "Una petición de credencial se respondió en el móvil o en otra ventana.",
  openedDialog: "La petición de credencial «{name}» está abierta en un diálogo.",
  openedCard: "La petición de credencial «{name}» está sobre el cuadro de mensaje.",
  strip: "Petición de credencial «{name}» · Abrir",
  stripHelp: "Abrir la petición de credencial",
  required: "obligatorio",
  optional: "Opcional",
  cancel: "Cancelar",
  save: "Guardar",
  close: "Cerrar",
  writes: "Permitir también peticiones que cambian datos (POST, PUT, PATCH, DELETE)",
  errInvalid: "Hay campos vacíos o no válidos. Revísalos e inténtalo de nuevo.",
  errSend: "No se pudo enviar la respuesta. Inténtalo de nuevo en un momento.",
  errRejected: "No se aceptó la respuesta. Inténtalo de nuevo.",
}

export const say = makeSay(EN, ES)
