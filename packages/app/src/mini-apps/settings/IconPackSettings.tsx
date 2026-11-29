import { useId } from "react";
import { useIconPacks } from "../../components/icons/iconPackContext";

/**
 * Picks the icon pack every themed icon draws with. Hidden until more than one
 * pack is installed, as the theme switch is with a single theme.
 */
export function IconPackSettings() {
  const name = useId();
  const { activePack, packs, setActivePack } = useIconPacks();
  if (packs.length < 2) {
    return null;
  }

  return (
    <fieldset className="app-settings-choices">
      <legend>Icons</legend>
      {packs.map((pack) => (
        <label key={pack.id}>
          <input
            checked={pack.id === activePack.id}
            name={name}
            onChange={() => setActivePack(pack.id)}
            type="radio"
            value={pack.id}
          />
          {pack.label}
        </label>
      ))}
    </fieldset>
  );
}
