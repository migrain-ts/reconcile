import * as React from "react"
import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

// Ledger Light Button — calm fintech CTA. The hero `default` is a solid
// cornflower-blue chip with a 1px darker rim and a soft low-alpha blue glow;
// it sinks 1px on press. Filled controls reuse this exact material.

const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap",
    "text-sm font-medium leading-none tracking-tight",
    "transition-[transform,box-shadow,background-color,border-color,color] duration-fast ease-out cursor-pointer",
    "focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30",
    "disabled:pointer-events-none disabled:opacity-50",
    "select-none [-webkit-tap-highlight-color:transparent]",
  ].join(" "),
  {
    variants: {
      variant: {
        default:
          "rounded-md border border-[var(--primary-rim)] bg-primary text-primary-foreground " +
          "shadow-[var(--shadow-primary)] hover:bg-primary/95 hover:shadow-[var(--shadow-primary-hover)] " +
          "active:translate-y-px active:shadow-[var(--shadow-primary-active)]",
        primary:
          "rounded-md border border-[var(--primary-rim)] bg-primary text-primary-foreground " +
          "shadow-[var(--shadow-primary)] hover:bg-primary/95 hover:shadow-[var(--shadow-primary-hover)] " +
          "active:translate-y-px active:shadow-[var(--shadow-primary-active)]",
        secondary:
          "rounded-md border border-border bg-card text-secondary-foreground " +
          "shadow-[var(--shadow-soft)] hover:bg-secondary hover:border-ring/30 " +
          "active:translate-y-px active:shadow-none",
        outline:
          "rounded-md border border-border bg-background text-foreground " +
          "hover:bg-muted hover:border-ring/35 " +
          "active:translate-y-px",
        ghost:
          "rounded-md bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground active:translate-y-px",
        destructive:
          "rounded-md border border-[var(--destructive-rim)] bg-destructive text-destructive-foreground " +
          "shadow-[var(--shadow-destructive)] hover:bg-destructive/95 " +
          "active:translate-y-px active:shadow-none",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        sm: "h-8 px-3 text-xs",
        default: "h-9 px-4 py-1.5 text-sm",
        lg: "h-10 px-6 text-sm",
        icon: "h-9 w-9",
        "icon-sm": "h-8 w-8",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends Omit<ButtonPrimitive.Props, "className">,
    VariantProps<typeof buttonVariants> {
  className?: string
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    // Callers written against the Radix API pass the element to become as a
    // child: <Button asChild><Link>…</Link></Button>. Base UI has no asChild,
    // it composes through `render`. Without this the prop reaches the DOM and
    // the anchor nests inside the button instead of replacing it, which stacks
    // the icon above the label and puts a link inside a button.
    if (asChild && React.isValidElement(props.children)) {
      const { children, ...rest } = props
      return (
        <ButtonPrimitive
          ref={ref}
          className={cn(buttonVariants({ variant, size, className }))}
          {...rest}
          // After the spread, so an explicit asChild child wins over a stray
          // render prop rather than being silently replaced by it.
          // SAFETY: this branch runs only when `asChild` is set, and the caller then
          // owns passing a single element for the slot to clone.
          render={children as React.ReactElement}
        />
      )
    }

    return (
      <ButtonPrimitive
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
