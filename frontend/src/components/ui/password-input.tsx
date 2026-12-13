import { useState, type ComponentProps } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "./button";
import { Input } from "./input";

export function PasswordInput(
  props: Readonly<Omit<ComponentProps<typeof Input>, "type" | "className">>,
): React.JSX.Element {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="relative">
      <Input
        {...props}
        type={revealed ? "text" : "password"}
        spellCheck={false}
        autoCapitalize="none"
        className="pr-12"
      />
      <Button
        variant="ghost"
        size="icon"
        className="absolute inset-y-0 right-1 my-auto text-muted-foreground"
        onClick={(): void => {
          setRevealed(!revealed);
        }}
        aria-label={revealed ? "Hide password" : "Show password"}
        aria-controls={props.id}
        disabled={props.disabled}
      >
        {revealed ? <EyeOff /> : <Eye />}
      </Button>
    </div>
  );
}
