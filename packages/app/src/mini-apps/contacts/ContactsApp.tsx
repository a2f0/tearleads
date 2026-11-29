import { ContactsProvider } from "../../stores/contacts/ContactsProvider";
import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { Contacts } from "./Contacts";

export function ContactsApp() {
  return (
    <LocalKeyringUnlockGate appName="Contacts">
      <AppWindow Provider={ContactsProvider}>
        <Contacts />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
