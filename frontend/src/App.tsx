import { World } from "./scene3d/World";
import { useAnalysis } from "./store/useAnalysis";
import { Hud } from "./ui/Hud";
import { useKeyboard } from "./ui/useKeyboard";

export function App() {
  useAnalysis();
  useKeyboard();
  return (<><div className="stage"><World /></div><Hud /></>);
}
