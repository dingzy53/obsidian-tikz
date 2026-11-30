# Lines starting with >

An option line that starts with `>`, outside any quote.

```tikz
\begin{tikzpicture}[
  >=stealth,
  scale=1.2
]
\draw[->] (0,0) -- (1,0);
\end{tikzpicture}
```

> [!note] In a callout
> ```tikz
> \begin{tikzpicture}[
> >=stealth,
> ]
> \draw[->] (0,0) -- (0,1);
> \end{tikzpicture}
> ```

> [!note] Outer callout
> > [!tip] Nested callout
> > ```tikz
> > \begin{tikzpicture}[
> > >=stealth,
> > ]
> > \draw[->] (0,0) -- (1,1);
> > \end{tikzpicture}
> > ```
