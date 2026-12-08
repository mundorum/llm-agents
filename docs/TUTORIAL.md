# Tutorial

## Scenario 1

### User Question
What was the cause of his father's death?

### Data Source 1: case
- **Label**: case
- **Content**:
```
A liquor dealer, 47 years old, is seen December 15, 1904. His father died at 67 of "obstruction of the bowels," his mother at 63 of pneumonia. He regularly used whiskey and beer to excess up to 1891 when he had an attack of bloody vomiting after a debauch. He had a similar attack in 1895 and again in 1902.
```

### Agent 1: Answer Extractor
- **Title**: Answer Extractor  
- **Prompt**:
```
Given this clinical case of a person:
---
{{case}}
---

Briefly answer the question:
---
{{question}}
---

Answer:
```
- **Model**: phi4-mini
- **Subscribe Topic**: START
- **Publish Topic**: SHORT_ANSWER
- **Show result in Final Result box** [x]

### Agent 2: Explainer
- **Title**: Explainer  
- **Prompt**:
```
Can you explain what is:
{{input}}

Answer:
```
- **Model**: MedAIBase/MedGemma1.5:4b
- **Subscribe Topic**: SHORT_ANSWER
- **Publish Topic**:
- **Show result in Final Result box** [x]