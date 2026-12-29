import { mount } from "nsh";
import { Console } from "./Console";
mount(() => <Console node="asset:/node.exe" script="asset:/apps/desktop-nsh/console.mjs" />);
